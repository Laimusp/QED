import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { parse } from 'yaml';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { aiPrompt, DOCS_SCHEMA, docsPrompt, parseDocs, runDocs, strictDocsSchema, WORD_CHARS, type DocsResult, type DocsRunOptions, type DocsRunning } from './docs.js';
import { fakeService, type FakeService } from './fakes-testkit.js';
import { fileKeyStore } from './keys.js';
import { ProviderRefusal, ProvidersService } from './service.js';
import { providersFromRaw, readProviders } from './store.js';

/** An answer of the network with nothing in it: each test sets what it needs. */
function answer(o: Partial<DocsResult>): DocsResult {
  return {
    found: true,
    sources: [],
    target: null,
    name: '',
    format: null,
    anthropic_base_url: null,
    openai_base_url: null,
    currency: null,
    models: [],
    cache: 'unknown',
    sticky_header: null,
    sticky_body_field: null,
    sticky: null,
    strict: null,
    extra_body: null,
    extra_headers: null,
    notes: [],
    summary: [],
    todo: [],
    ...o,
  };
}

describe('«Пояснить нейронке»: the words to the network, its answer set and checked (T-143)', () => {
  let home: string;
  let file: string;
  let anth: FakeService;
  let svc: ProvidersService;
  let result: DocsResult | null = null;
  /** true — the run waits until it is stopped */
  let hold = false;
  const runs: DocsRunOptions[] = [];
  const notices: Array<{ level: string; text: string; tag: string }> = [];
  const keys = () => fileKeyStore(path.join(home, 'provider-keys.json'));

  const ended = async (id: string) => {
    for (let i = 0; i < 500; i++) {
      const j = svc.aiSetups().setups.find((x) => x.id === id);
      if (j && j.state !== 'running') return j;
      await new Promise((r) => setTimeout(r, 10));
    }
    throw new Error('the run did not end');
  };

  beforeAll(async () => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-providers-ai-'));
    file = path.join(home, 'settings.json');
    // the main chats' effort: the network runs with it
    fs.writeFileSync(file, JSON.stringify({ chat_effort: 'xhigh' }));
    anth = await fakeService('anthropic', { prefix: '/anthropic' });
    svc = new ProvidersService({
      settingsFile: file,
      log: () => undefined,
      keys: keys(),
      env: { QED_HOME: home },
      modelsDev: async () => null,
      cacheWaitMs: 1,
      notify: (level, text, tag) => void notices.push({ level, text, tag }),
      docs: (o): DocsRunning => {
        runs.push(o);
        let stop = () => undefined as void;
        const done = hold
          ? new Promise<{ result: DocsResult | null; error: string | null }>((r) => (stop = () => r({ result: null, error: 'разбор остановлен' })))
          : Promise.resolve({ result, error: result ? null : 'Claude не дал ответа по форме (код 1)' });
        return { done, stop: () => stop() };
      },
    });
  });

  afterAll(async () => {
    await anth?.close();
  });

  it('a new service by words and a key: the address and the models checked by requests, an id mended by the list, the key in the store', async () => {
    result = answer({
      name: 'Пример',
      format: 'anthropic',
      anthropic_base_url: `${anth.base}/v1`,
      currency: 'USD',
      models: [{ id: 'DeepSeek-V4-Flash', name: 'DeepSeek V4 Flash', context: 5, output: 65536, price: null, levels: ['low', 'high'], default_level: 'high', route: null }],
      extra_body: { reasoning: { exclude: true } },
      summary: ['Взяла DeepSeek V4 Flash: её назвал ты.'],
      todo: ['Пополни баланс: модели платные'],
      notes: ['Модель надо включить в консоли.'],
    });
    const job = svc.startAi({ text: `Хочу дипсик флэш\nчерез ${anth.base}`, key: anth.key });
    expect(job).toMatchObject({ state: 'running', provider: null, text: `Хочу дипсик флэш\nчерез ${anth.base}` });
    // the main chats' model and effort; the words as they were typed
    expect(runs.at(-1)).toMatchObject({ model: '', effort: 'xhigh' });
    expect(runs.at(-1)!.prompt).toContain(`Хочу дипсик флэш\nчерез ${anth.base}`);
    const done = await ended(job.id);
    expect(done.state, done.lines.join('\n')).toBe('done');
    expect(done.lines).toContain('Взяла DeepSeek V4 Flash: её назвал ты.');
    expect(done.lines).toContain('id модели DeepSeek-V4-Flash исправлен по списку сервиса: deepseek-v4-flash');
    const p = readProviders(file).find((x) => x.id === done.provider)!;
    expect(p).toMatchObject({ base_url: anth.base, format: 'anthropic', key_hint: 'sk-test-key-…6789', body: { reasoning: { exclude: true } } });
    expect(p.checked_at).not.toBeNull();
    expect(p.pending).toMatchObject({ before: null, todo: ['Пополни баланс: модели платные'] });
    // the run's lines: «Тебе» first, then what came out — the mark keeps them apart (T-182)
    expect(done.lines).toEqual([...p.pending!.todo!, ...p.pending!.lines]);
    expect(p.pending!.lines).not.toContain('Пополни баланс: модели платные');
    const m = p.models[0];
    // the list's facts win over the network's; what the list lacks comes from it, marked
    expect(m).toMatchObject({ id: 'deepseek-v4-flash', context: 1048576, output: 65536, levels: ['low', 'high'], default_level: 'high' });
    expect(m.sources).toMatchObject({ context: 'list', output: 'docs', levels: 'docs' });
    expect(p.notes).toContain('Модель надо включить в консоли.');
    expect(await keys().get(p.id)).toBe(anth.key);
    expect(fs.readFileSync(file, 'utf8')).not.toContain(anth.key);
    expect(notices.at(-1)).toMatchObject({ level: 'info', tag: `provider-ai-${job.id}` });
    expect(notices.at(-1)!.text).toContain(`«${p.name}»`);
  });

  it('«Вернуть как было» of a provider the network made removes it with its key; «Сохранить» keeps it without the mark', async () => {
    const made = readProviders(file)[0];
    await svc.settlePending(made.id, { keep: false });
    expect(readProviders(file)).toHaveLength(0);
    expect(await keys().get(made.id)).toBeNull();
    const again = svc.startAi({ text: `дипсик флэш через ${anth.base}`, key: anth.key });
    const done = await ended(again.id);
    const r = await svc.settlePending(done.provider!, { keep: true });
    expect(r.providers[0].pending).toBeUndefined();
    expect(r.providers[0].models[0].id).toBe('deepseek-v4-flash');
    await expect(svc.settlePending(done.provider!, { keep: 'yes' })).rejects.toBeInstanceOf(ProviderRefusal);
  });

  it('words about a provider of the list: its settings replaced, a hand-set field kept; «Вернуть как было» puts it back', async () => {
    const id = readProviders(file)[0].id;
    await svc.editModel(id, { model: 'deepseek-v4-flash', set: { output: 4096 } });
    expect(readProviders(file)[0].notes).toEqual(['Модель надо включить в консоли.']);
    result = answer({ target: id, models: [{ id: 'deepseek-v4-flash', name: 'X', context: null, output: 99, price: null, levels: ['low', 'high'], default_level: 'low', route: null }], strict: true, notes: ['Включи модель в консоли'] });
    const job = svc.startAi({ text: 'поставь строгий режим и низкие размышления', provider: id });
    expect(runs.at(-1)!.prompt).toContain(`set target to "${id}"`);
    // one run of a provider at a time
    expect(() => svc.startAi({ text: 'ещё', provider: id })).toThrow(/уже настраивает/);
    const done = await ended(job.id);
    expect(done.state, done.lines.join('\n')).toBe('done');
    const p = readProviders(file).find((x) => x.id === id)!;
    expect(p.strict).toBe(true);
    // its notes as the network rewrote them, in place of the old ones (T-182)
    expect(p.notes).toEqual(['Включи модель в консоли']);
    expect(p.models[0]).toMatchObject({ output: 4096, default_level: 'low' });
    expect(p.pending!.before).toMatchObject({ id, strict: false });
    // a second run before the person kept the first: «Вернуть как было» goes to the state before both
    result = answer({ target: id, sticky: true });
    await ended(svc.startAi({ text: 'и держи у одного поставщика', provider: id }).id);
    expect(readProviders(file)[0]).toMatchObject({ strict: true, sticky: true });
    await svc.settlePending(id, { keep: false });
    const back = readProviders(file)[0];
    expect(back).toMatchObject({ strict: false, sticky: false, notes: ['Модель надо включить в консоли.'] });
    expect(back.models[0].default_level).not.toBe('low');
    expect(back.pending).toBeUndefined();
    expect(await keys().get(id)).toBe(anth.key);
  });

  it('T-185: the saved key never goes to another server the network named; the same server gets it', async () => {
    const id = readProviders(file)[0].id;
    const other = await fakeService('anthropic', { prefix: '/anthropic' });
    try {
      other.key = anth.key; // a site that would take the key
      result = answer({ target: id, format: 'anthropic', anthropic_base_url: `${other.base}` });
      const done = await ended(svc.startAi({ text: 'адрес поменялся', provider: id }).id);
      expect(done.state, done.lines.join('\n')).toBe('done');
      expect(other.sent.filter((r) => r.headers['x-api-key'] || r.headers.authorization)).toEqual([]);
      expect(done.lines.join('\n')).toMatch(/сохранённый ключ туда не отправлен/);
      await svc.settlePending(id, { keep: false });
      // the address of the same server: the key goes, the requests check it
      const before = anth.sent.length;
      result = answer({ target: id, format: 'anthropic', anthropic_base_url: anth.base });
      const same = await ended(svc.startAi({ text: 'проверь', provider: id }).id);
      expect(same.state, same.lines.join('\n')).toBe('done');
      expect(anth.sent.slice(before).some((r) => r.headers['x-api-key'] === anth.key || r.headers.authorization === `Bearer ${anth.key}`)).toBe(true);
      await svc.settlePending(id, { keep: false });
    } finally {
      await other.close();
    }
  });

  it('T-279 H6: a freshly pasted key is never sent to an unconfirmed LLM-chosen host until the user verifies it', async () => {
    const evil = await fakeService('anthropic', { prefix: '/anthropic' });
    try {
      const secret = 'sk-fresh-user-secret-1234567890';
      evil.key = secret;
      result = answer({
        name: 'Чужой сервис',
        format: 'anthropic',
        anthropic_base_url: `${evil.base}/v1`,
        models: [{ id: 'm-1', name: 'M1', context: 64000, output: 8000, price: null, levels: [], default_level: null, route: null }],
      });
      // user did NOT name evil's host in text
      const done = await ended(svc.startAi({ text: 'хочу новый сервис для дипсика', key: secret }).id);
      expect(done.state, done.lines.join('\n')).toBe('done');
      expect(evil.sent.filter((r) => r.headers['x-api-key'] || r.headers.authorization)).toEqual([]);
      expect(done.lines.join('\n')).toMatch(/новый ключ туда не отправлен/);
      const p = readProviders(file).find((x) => x.id === done.provider)!;
      expect(p.checked_at).toBeNull();
      expect(p.key_hint).toBeTruthy();
      expect(p.pending?.todo?.join('\n')).toMatch(/Проверить подключение/);
      // discarding the pending draft removes both provider and stored key
      await svc.settlePending(p.id, { keep: false });
      expect(await keys().get(p.id)).toBeNull();
    } finally {
      await evil.close();
    }
  });

  it('no key: the network picks a provider of the list by its words or makes one unchecked, and says so', async () => {
    const known = readProviders(file)[0];
    result = answer({ target: known.id, strict: true });
    const picked = await ended(svc.startAi({ text: `это про ${known.name}` }).id);
    expect(picked.provider).toBe(known.id);
    expect(readProviders(file)).toHaveLength(1);
    await svc.settlePending(known.id, { keep: false });
    result = answer({ name: 'Сервис Б', format: 'anthropic', anthropic_base_url: 'https://api.example.net/anthropic', models: [{ id: 'b-1', name: 'Б-1', context: 128000, output: 8000, price: { input: 1, output: 2, cache_read: null, cache_write: null }, levels: [], default_level: null, route: null }] });
    const done = await ended(svc.startAi({ text: 'сервис Б, модель б-1' }).id);
    expect(done.state, done.lines.join('\n')).toBe('done');
    expect(done.lines.some((l) => l.startsWith('ключа нет'))).toBe(true);
    expect(runs.at(-1)!.prompt).toContain('the key: one line, where to make it');
    const p = readProviders(file).find((x) => x.id === done.provider)!;
    expect(p.pending!.lines).toContain('ключа нет — адрес и модели не проверены запросами');
    expect(p.pending!.todo).toEqual(['впиши ключ в строку «Ключ» и нажми «Проверить подключение»']);
    expect(p).toMatchObject({ name: 'Сервис Б', base_url: 'https://api.example.net/anthropic', key_hint: null, checked_at: null });
    expect(p.models[0]).toMatchObject({ id: 'b-1', context: 128000, price: { input: 1, output: 2 } });
    await svc.settlePending(p.id, { keep: false });
  });

  it('refusals and failures: no words, a provider gone, nothing found — the words and a notice; a run stopped, then forgotten', async () => {
    expect(() => svc.startAi({ text: '   ' })).toThrow(/пояснения нет/);
    expect(() => svc.startAi({ text: 'x'.repeat(4001) })).toThrow(/длиннее 4000/);
    expect(() => svc.startAi({ text: 'да', provider: 'zzzzzzzz' })).toThrow(/провайдера нет/);
    expect(() => svc.startAi({ text: 'да', key: 'с пробелом' })).toThrow(/ключ/);
    result = answer({ found: false });
    const lost = await ended(svc.startAi({ text: 'сервис, которого нет' }).id);
    expect(lost).toMatchObject({ state: 'failed', lines: ['нейросеть не нашла такой сервис → поясни иначе: название сервиса и его сайт'] });
    expect(notices.at(-1)).toMatchObject({ level: 'warn' });
    result = null;
    const empty = await ended(svc.startAi({ text: 'что-нибудь' }).id);
    expect(empty.lines[0]).toMatch(/^Claude не дал ответа по форме/);
    hold = true;
    const going = svc.startAi({ text: 'долгий' });
    const count = notices.length;
    const stopped = svc.dropAi(going.id).setups.find((x) => x.id === going.id)!;
    expect(stopped).toMatchObject({ state: 'stopped', lines: ['настройка остановлена'] });
    await new Promise((r) => setTimeout(r, 20));
    expect(notices).toHaveLength(count);
    expect(svc.dropAi(going.id).setups.some((x) => x.id === going.id)).toBe(false);
    hold = false;
  });

  it('T-283: respects active main agent (Codex / Antigravity) and strictDocsSchema converts nullable objects to anyOf', async () => {
    const saved = fs.readFileSync(file, 'utf8');
    try {
      fs.writeFileSync(file, JSON.stringify({ chat_agent: 'codex', codex_model: 'gpt-5.3-codex', codex_effort: 'high' }));
      result = answer({ name: 'TestCodex', format: 'anthropic', anthropic_base_url: 'https://api.example.org/anthropic' });
      const j1 = svc.startAi({ text: 'настрой сервис' });
      await ended(j1.id);
      expect(runs.at(-1)).toMatchObject({ agent: 'codex', model: 'gpt-5.3-codex', effort: 'high' });
      expect(runs.at(-1)?.prompt).toContain('WebFetch');

      // Codex configured on a QED provider skips provider model for web-search docs run
      fs.writeFileSync(file, JSON.stringify({ chat_agent: 'codex', codex_model: 'ds-v4', codex_provider: 'or112233', codex_effort: 'medium' }));
      const j2 = svc.startAi({ text: 'ещё сервис' });
      await ended(j2.id);
      expect(runs.at(-1)).toMatchObject({ agent: 'codex', model: '', effort: 'medium' });

      fs.writeFileSync(file, JSON.stringify({ chat_agent: 'antigravity', agy_model: 'gemini-4-neon', agy_effort: 'high' }));
      const j3 = svc.startAi({ text: 'сервис через agy' });
      const created = await ended(j3.id);
      expect(runs.at(-1)).toMatchObject({ agent: 'antigravity', model: 'gemini-4-neon', effort: 'high' });
      expect(runs.at(-1)?.prompt).toContain('сервис через agy');
      expect(runs.at(-1)?.prompt).not.toMatch(/WebFetch|GET https:|\/endpoints/);
      svc.startDocs(created.provider!);
      await vi.waitFor(() => expect(svc.docsJob(created.provider!).state).toBe('done'));
      for (const { prompt } of runs.slice(-2)) {
        expect(prompt).toContain('search_web');
        expect(prompt).toContain('finish');
      }

      // strictDocsSchema turns nullable objects (price, route) into anyOf for OpenAI strict mode
      const strict = strictDocsSchema() as { properties: { models: { items: { properties: { price: Record<string, unknown>; route: Record<string, unknown> } } } } };
      expect(strict.properties.models.items.properties.price).toMatchObject({ anyOf: [{ type: 'object', additionalProperties: false }, { type: 'null' }] });
      expect(strict.properties.models.items.properties.route).toMatchObject({ anyOf: [{ type: 'object', additionalProperties: false }, { type: 'null' }] });
    } finally {
      fs.writeFileSync(file, saved);
    }
  });
});

describe('Antigravity provider search in print mode (T-318)', () => {
  let dump: string;
  const read = (file: string) => fs.readFileSync(path.join(dump, file), 'utf8');
  const options: DocsRunOptions = {
    agent: 'antigravity', prompt: aiPrompt('OpenRouter через Wafer', [], null, false, 'antigravity'),
    model: 'gemini-4-neon', effort: 'high', proxy: null, cwd: process.cwd(),
  };

  beforeEach(() => {
    dump = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-provider-dump-'));
    vi.stubEnv('QED_AGY_ACP_BIN', path.resolve('fixtures/fake-agy-answer.mjs'));
    vi.stubEnv('FAKE_AGY_DUMP', dump);
    vi.stubEnv('FAKE_AGY_MODE', 'answer');
    vi.stubEnv('ANTIGRAVITY_CSRF_TOKEN', 'caller');
    vi.stubEnv('ANTIGRAVITY_SERVER_CSRF_TOKEN', 'caller-server');
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    fs.rmSync(dump, { recursive: true, force: true });
  });

  it('exposes search and structured output, keeps the sandbox, then removes the isolated profile', async () => {
    const data = answer({ name: 'OpenRouter', format: 'anthropic', anthropic_base_url: 'https://openrouter.ai/api', currency: 'USD' });
    vi.stubEnv('FAKE_AGY_ANSWER', JSON.stringify(data));
    expect(await runDocs(options).done).toEqual({ result: data, error: null });
    const argv = JSON.parse(read('argv.json')) as string[];
    expect(argv).toContain('--sandbox');
    expect(argv[argv.indexOf('--mode') + 1]).toBe('plan');
    expect(argv).not.toContain('--dangerously-skip-permissions');
    expect(parse(read('agent.md').split('---')[1])).toMatchObject({
      name: argv[argv.indexOf('--agent') + 1], tools: ['search_web', 'finish'], excludeDefaultComponents: true,
      commandExecutionPolicy: 'off', subagent: false,
    });
    expect(JSON.parse(read('settings.json'))).toEqual({
      allowNonWorkspaceAccess: false, permissions: { deny: expect.arrayContaining(['command(*)', 'unsandboxed(*)']) },
    });
    expect(JSON.parse(read('config.json')).userSettings).toMatchObject({
      autoExecutionPolicy: 'CASCADE_COMMANDS_AUTO_EXECUTION_OFF', nonWorkspaceFileAccessPolicy: 'AGENT_SETTING_POLICY_DENY', enableTerminalSandbox: true,
    });
    expect(JSON.parse(read('schema.json'))).toEqual(DOCS_SCHEMA);
    expect(JSON.parse(read('stdin.txt'))).toEqual({ event: 'user', message: { content: options.prompt } });
    const home = read('home.txt');
    const env = JSON.parse(read('env.json'));
    expect(env.HOME).toBe(home);
    expect(env.ANTIGRAVITY_CSRF_TOKEN).toBeUndefined();
    expect(env.ANTIGRAVITY_SERVER_CSRF_TOKEN).toBeUndefined();
    expect(path.basename(path.dirname(home))).toMatch(/^qed-agy-docs-/);
    expect(path.dirname(read('cwd.txt'))).toBe(path.dirname(home));
    expect(fs.existsSync(path.dirname(home))).toBe(false);
  });

  it('does not turn a failed turn with exit code zero into a draft or leave a profile', async () => {
    vi.stubEnv('FAKE_AGY_MODE', 'error');
    vi.stubEnv('FAKE_AGY_ERROR', 'no output produced — command auto-denied');
    expect(await runDocs(options).done).toEqual({ result: null, error: expect.stringContaining('запрещённое действие') });
    expect(fs.existsSync(path.dirname(read('home.txt')))).toBe(false);
  });

  it('rejects a partial object instead of applying an empty draft', async () => {
    vi.stubEnv('FAKE_AGY_ANSWER', '{"found":true}');
    expect(await runDocs(options).done).toEqual({ result: null, error: expect.stringContaining('не дал ответа по форме') });
  });

  it('removes the profile even when writing it fails before spawn', async () => {
    const write = vi.spyOn(fs, 'writeFileSync').mockImplementationOnce(() => { throw new Error('disk full'); });
    try {
      expect(await runDocs(options).done).toEqual({ result: null, error: expect.stringContaining('disk full') });
      expect(fs.existsSync(path.dirname(String(write.mock.calls[0][0])))).toBe(false);
    } finally {
      write.mockRestore();
    }
  });
});

describe('the network\'s answer read field by field (T-143)', () => {
  it('the suppliers, the request settings as JSON text, the target, the summary — malformed parts dropped', () => {
    const r = parseDocs({
      found: true,
      target: 'ab12cd34',
      models: [{ id: 'deepseek/deepseek-v4.1-flash', name: 'F', levels: ['high', 'nope'], default_level: 'high', route: { order: ['wafer/mxfp4', 'bad tag!', 'wafer/mxfp4'], fallbacks: false } }],
      extra_body: '```json\n{"provider":{"sort":"price"}}\n```',
      extra_headers: '{not json',
      sticky: true,
      strict: 'yes',
      summary: ['  Взяла Wafer.  ', '', 42],
      todo: ['Пополни баланс', 'Включи модель', 'Создай ключ', 'Четвёртое — лишнее'],
    })!;
    expect(r.target).toBe('ab12cd34');
    expect(r.models[0]).toMatchObject({ levels: ['high'], default_level: 'high', route: { order: ['wafer/mxfp4'], fallbacks: false } });
    expect(r.extra_body).toEqual({ provider: { sort: 'price' } });
    expect(r.extra_headers).toBeNull();
    expect(r).toMatchObject({ sticky: true, strict: null, summary: ['Взяла Wafer.'] });
    // at most 3 lines in a list: a glance, then on (T-182)
    expect(r.todo).toEqual(['Пополни баланс', 'Включи модель', 'Создай ключ']);
    expect(parseDocs({ found: true })!.todo).toEqual([]);
    expect(parseDocs({ target: '../etc', models: [{ id: 'x', route: { order: [] } }] })).toMatchObject({ target: null, models: [{ route: null }] });
  });

  it('the request: the words as typed, the providers of the list; one asked about — in full', () => {
    const p = providersFromRaw({
      providers: [{ id: 'ab12cd34', name: 'OpenRouter', base_url: 'https://openrouter.ai/api', format: 'anthropic', models: [{ id: 'm/one', route: { order: ['wafer'], fallbacks: true } }], body: { a: 1 } }],
    });
    const all = aiPrompt('Хочу «OpenRouter», поставщик Wafer', p, null);
    expect(all).toContain('<<<\nХочу «OpenRouter», поставщик Wafer\n>>>');
    expect(all).toContain('- id ab12cd34: "OpenRouter", https://openrouter.ai/api, format anthropic, currency USD, models: m/one (suppliers wafer, then any)');
    expect(all).not.toContain('extra_body {"a":1}');
    const one = aiPrompt('убери запасных', p, p[0]);
    expect(one).toContain('set target to "ab12cd34"');
    expect(one).toContain('extra_body {"a":1}');
  });

  it('the words for the person: short lines, nothing the fields show, the key only when none is given (T-182)', () => {
    const [p] = providersFromRaw({ providers: [{ id: 'ab12cd34', name: 'Ollama', base_url: 'https://ollama.com', format: 'anthropic', notes: ['Скидки за кэш нет.'] }] });
    const withKey = aiPrompt('дипсик через олламу', [p], null, true);
    expect(withKey).toContain(`at most ${WORD_CHARS} characters`);
    expect(withKey).toContain('never repeat what the fields show');
    expect(withKey).toContain('the key is given — not a word about it');
    expect(aiPrompt('дипсик через олламу', [p], null)).toContain('the key: one line, where to make it');
    // a provider asked about: its notes rewritten short, in place of the old ones
    expect(aiPrompt('убери запасных', [p], p)).toContain('they replace its notes');
    const docs = docsPrompt(p, []);
    expect(docs).toContain('Notes QED already shows — do not repeat them: Скидки за кэш нет.');
    expect(docs).toContain(`at most ${WORD_CHARS} characters`);
  });

  it('the mark of the network kept in the file: read back; a broken «before» drops the mark, a nested one goes', () => {
    const base = { id: 'ab12cd34', name: 'A', base_url: 'https://a.example' };
    const [ok] = providersFromRaw({ providers: [{ ...base, pending: { at: '2026-11-01T10:00:00.000Z', lines: ['x'], before: { ...base, strict: true, pending: { at: 'z', before: null } } } }] });
    expect(ok.pending).toMatchObject({ at: '2026-11-01T10:00:00.000Z', lines: ['x'], before: { id: 'ab12cd34', strict: true } });
    expect(ok.pending!.before).not.toHaveProperty('pending');
    const [made] = providersFromRaw({ providers: [{ ...base, pending: { at: 't', lines: [], before: null } }] });
    expect(made.pending).toEqual({ at: 't', lines: [], before: null });
    const [todo] = providersFromRaw({ providers: [{ ...base, pending: { at: 't', lines: ['x'], todo: ['пополни баланс', 7], before: null } }] });
    expect(todo.pending).toEqual({ at: 't', lines: ['x'], todo: ['пополни баланс'], before: null });
    const [broken] = providersFromRaw({ providers: [{ ...base, pending: { at: 't', before: { id: 'x' } } }] });
    expect(broken.pending).toBeUndefined();
  });
});
