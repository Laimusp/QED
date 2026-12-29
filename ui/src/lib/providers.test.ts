import { describe, expect, it } from 'vitest';
import { EFFORT_LEVELS, PROVIDER_EXTRA_MAX, THINK_LEVELS, foundLevels, providerModelProfileId, type AgyModel, type CatalogModel, type CodexModel, type ModelOption, type ModelProfile, type Provider, type ProviderEndpoint, type ProviderModel } from '@shared/api';
import {
  AI_TITLE_MAX,
  aiTitle,
  availableKeysCount,
  checkWords,
  choiceValue,
  countBulkKeyLines,
  draftChanges,
  endpointFacts,
  endpointVariant,
  endpointWarning,
  extraLine,
  extraText,
  fieldMark,
  filterCatalog,
  formatCooldownShort,
  formLevels,
  keepLevel,
  keysCount,
  keyStatusInfo,
  levelWords,
  manualModelId,
  modelDraft,
  moneyHint,
  parseChoice,
  parseExtra,
  parsePrice,
  parseTokens,
  priceWords,
  profileHintWords,
  profileLevels,
  profileModelGroups,
  isProviderModelId,
  providerFacts,
  providerRowStatus,
  routeOrder,
  routeWords,
  sessionMoney,
  sessionProfile,
  splitHint,
  windowWords,
} from './providers';
import { clock } from './time';

const T0 = Date.parse('2026-10-31T21:40:00+03:00');
const iso = (ms: number) => new Date(ms).toISOString();

const flash: ProviderModel = {
  id: 'deepseek/deepseek-v4.1-flash-1017',
  name: 'DeepSeek V4.1 Flash',
  context: 1048576,
  output: 393216,
  price: { input: 0.15, output: 0.6, cache_read: 0.003, cache_write: null },
  levels: ['off', 'low', 'high', 'max'],
  default_level: 'high',
  sources: { name: 'list', context: 'list', output: 'list', price: 'list', levels: 'models.dev', default_level: 'service' },
  edited: [],
};
const kimi: ProviderModel = { ...flash, id: 'moonshotai/kimi-k2.5:free', name: 'Kimi K2.5', price: { input: 0.6, output: null, cache_read: null, cache_write: null }, levels: [], default_level: null };

const provider = (over: Partial<Provider> = {}): Provider => ({
  id: 'or7k2m9q',
  name: 'OpenRouter',
  base_url: 'https://openrouter.ai/api/',
  service: 'openrouter',
  format: 'anthropic',
  key_hint: 'sk-or-v1-…a1b2',
  currency: 'USD',
  proxy: false,
  sticky: true,
  strict: false,
  body: {},
  headers: {},
  models: [flash, kimi],
  missing: [],
  notes: [],
  checked_at: null,
  ...over,
});
const OR = provider();
const MISTRAL = provider({ id: 'ms5b2c7d', name: 'Mistral', format: 'openai-chat', models: [{ ...flash, id: 'mistral-large-3', name: 'Mistral Large 3' }] });
const EMPTY = provider({ id: 'px4h6j2k', name: 'ProxyAPI', models: [] });

const CLAUDE: ModelOption[] = [
  { value: 'default', name: 'Default (recommended)', resolved: 'claude-opus-5-5', efforts: [...EFFORT_LEVELS] },
  { value: 'opus', name: 'Opus 5.5', resolved: 'claude-opus-5-5', efforts: [...EFFORT_LEVELS] },
  { value: 'haiku', name: 'Haiku 5.5', resolved: 'claude-haiku-5-5', efforts: [] },
  { value: 'claude-opus-4-8', name: 'Opus 4.8', resolved: 'claude-opus-4-8', efforts: ['low', 'medium', 'high', 'max'] },
];

describe('«Свои параметры запроса»: the JSON is checked before it goes', () => {
  it('empty is none; an object goes as it is; shown back pretty, one line on the closed row', () => {
    expect(parseExtra('  ', 'body')).toEqual({ value: {} });
    const body = '{"provider":{"order":["wafer"],"allow_fallbacks":false}}';
    expect(parseExtra(body, 'body')).toEqual({ value: { provider: { order: ['wafer'], allow_fallbacks: false } } });
    expect(parseExtra('{"X-Title": "QED"}', 'headers')).toEqual({ value: { 'X-Title': 'QED' } });
    expect(extraText({})).toBe('');
    expect(extraText({ a: 1 })).toBe('{\n  "a": 1\n}');
    expect(extraLine({})).toBe('');
    expect(extraLine({ provider: { order: ['wafer'] } })).toBe('{"provider":{"order":["wafer"]}}');
    expect(extraLine({ a: 'x'.repeat(100) }, 20)).toHaveLength(20);
  });

  it('broken JSON says where; not an object, a header that is not a string or has a bad name, too long — each says what to do', () => {
    expect(parseExtra('{"a": 1,\n "b" 2}', 'body').error).toBe('Не JSON (строка 2, знак 6) → проверь кавычки, запятые и скобки.');
    expect(parseExtra('{"a": 1,\n "b": }', 'body').error).toBe('Не JSON (лишний знак «}») → проверь кавычки, запятые и скобки.');
    expect(parseExtra('{"a": 1', 'body').error).toMatch(/^Не JSON \(строка 1, знак 8\)/);
    expect(parseExtra('[1, 2]', 'body').error).toMatch(/^Это не объект → /);
    expect(parseExtra('null', 'body').error).toMatch(/^Это не объект/);
    expect(parseExtra('"text"', 'headers').error).toMatch(/^Это не объект/);
    expect(parseExtra('{"X-Title": 5}', 'headers').error).toBe('Заголовок «X-Title»: значение не строка → возьми его в кавычки.');
    expect(parseExtra('{"bad name": "x"}', 'headers').error).toMatch(/^Имя заголовка «bad name» с недопустимыми знаками/);
    // the body may hold any value; only the headers are strings
    expect(parseExtra('{"n": 5, "on": true}', 'body').value).toEqual({ n: 5, on: true });
    const long = JSON.stringify({ a: 'x'.repeat(PROVIDER_EXTRA_MAX) });
    expect(parseExtra(long, 'body').error).toMatch(/^Длиннее 8\s000 знаков → сократи\.$/);
    expect(parseExtra(JSON.stringify({ a: 'x'.repeat(PROVIDER_EXTRA_MAX - 20) }), 'body').error).toBeUndefined();
  });
});

describe('the models a profile may take (T-134)', () => {
  it('Claude Code first (latest, then older versions), then a group per provider a session can start on, with models', () => {
    const GIGA = provider({ id: 'gc1a2b3c', name: 'GigaChat', service: 'gigachat', format: 'openai-chat', models: [{ ...flash, id: 'GigaChat-2-Max', name: 'GigaChat 2 Max' }] });
    // the OpenAI format goes through the server's translator (T-139); GigaChat it cannot take, a provider without models has none
    const groups = profileModelGroups(CLAUDE, [OR, MISTRAL, GIGA, EMPTY]);
    expect(groups.map((g) => g.label)).toEqual([null, 'Прежние версии', 'OpenRouter', 'Mistral']);
    expect(groups[0].options.map((o) => o.label)).toEqual(['По умолчанию · Opus 5.5', 'Opus 5.5', 'Haiku 5.5']);
    expect(groups[1].options.map((o) => o.label)).toEqual(['Opus 4.8']);
    expect(groups[2].options).toEqual([
      { value: choiceValue({ provider: 'or7k2m9q', model: flash.id }), label: 'DeepSeek V4.1 Flash · OpenRouter' },
      { value: choiceValue({ provider: 'or7k2m9q', model: kimi.id }), label: 'Kimi K2.5 · OpenRouter' },
    ]);
    // the list of Claude Code not read yet: the providers still offer theirs
    expect(profileModelGroups([], [OR]).map((g) => g.label)).toEqual(['OpenRouter']);
  });

  it('a choice survives ids with «/» and «:»; anything else is no choice', () => {
    const c = { provider: 'or7k2m9q', model: 'moonshotai/kimi-k2.5:free' };
    expect(parseChoice(choiceValue(c))).toEqual(c);
    expect(parseChoice(choiceValue({ provider: null, model: 'opus' }))).toEqual({ provider: null, model: 'opus' });
    expect(parseChoice('')).toBeNull();
    expect(parseChoice('opus')).toBeNull();
    expect(parseChoice('[1, 2]')).toBeNull();
  });

  it('levels: a provider model — its own, none = its default; Claude — its efforts, none = the board setting; a model without levels — nothing to choose', () => {
    expect(profileLevels({ provider: 'or7k2m9q', model: flash.id }, CLAUDE, [OR])).toEqual({ levels: ['off', 'low', 'high', 'max'], none: 'как у модели по умолчанию (высокая)', empty: false });
    expect(profileLevels({ provider: 'or7k2m9q', model: kimi.id }, CLAUDE, [OR])).toMatchObject({ levels: [], empty: true });
    expect(profileLevels({ provider: 'or7k2m9q', model: 'gone' }, CLAUDE, [OR])).toMatchObject({ levels: [], empty: true });
    expect(profileLevels({ provider: null, model: 'claude-opus-4-8' }, CLAUDE, [OR])).toEqual({ levels: ['low', 'medium', 'high', 'max'], none: 'как в настройках', empty: false });
    expect(profileLevels({ provider: null, model: 'haiku' }, CLAUDE, [])).toMatchObject({ levels: [], empty: true });
    // the list not read yet: every level of Claude Code
    expect(profileLevels({ provider: null, model: 'opus' }, [], undefined).levels).toEqual([...EFFORT_LEVELS]);
    expect(keepLevel('high', ['low', 'high'])).toBe('high');
    expect(keepLevel('xhigh', ['low', 'high'])).toBeNull();
    expect(keepLevel(null, ['low'])).toBeNull();
  });

  it('the row of a profile: model · provider · level · instructions', () => {
    const p: ModelProfile = { id: 'c9d0e1f2', name: 'DeepSeek', model: flash.id, provider: 'or7k2m9q', level: 'high', prompt: 'a\nb\nc\nd\n' };
    expect(profileHintWords(p, CLAUDE, [OR])).toBe('DeepSeek V4.1 Flash · OpenRouter · высокая');
    // the providers not read yet: the model's id, no provider's name; one that went — says so
    expect(profileHintWords(p, CLAUDE, undefined)).toBe(`${flash.id} · высокая`);
    expect(profileHintWords(p, CLAUDE, [])).toBe(`${flash.id} · провайдер удалён · высокая`);
    expect(profileHintWords({ id: 'a', name: 'b', model: 'claude-opus-4-8', prompt: '' }, CLAUDE, [OR])).toBe('Opus 4.8');
    expect(profileHintWords({ id: 'a', name: 'b', model: 'opus', level: 'max', prompt: 'x' }, CLAUDE, [OR])).toBe('Opus 5.5 · максимальная');
    expect(profileHintWords({ id: 'a', name: 'b', model: 'opus', prompt: 'x', prompt_mode: 'both' }, CLAUDE, [OR])).toBe('Opus 5.5 · в фоне и в чат');
    expect(profileHintWords({ id: 'a', name: 'b', model: 'opus', level: 'high', prompt: 'x', prompt_mode: 'chat' }, CLAUDE, [OR])).toBe(
      'Opus 5.5 · высокая · только в чат',
    );
    expect(profileHintWords({ id: 'a', name: 'b', model: 'opus', prompt: '', layout_switch: true }, CLAUDE, [OR])).toBe(
      'Opus 5.5 · смена раскладки',
    );
    expect(profileHintWords({ id: 'a', name: 'b', model: 'opus', prompt: '', send_mode: 'file' }, CLAUDE, [OR])).toBe(
      'Opus 5.5 · через файл',
    );
    expect(profileHintWords({ id: 'a', name: 'b', model: 'opus', prompt: 'x', prompt_mode: 'chat', layout_switch: true, send_mode: 'file' }, CLAUDE, [OR])).toBe(
      'Opus 5.5 · только в чат · смена раскладки · через файл',
    );
  });
});

describe('the money of a session on a provider', () => {
  const profile = { model: flash.id, provider: 'or7k2m9q' };
  const usage = { [flash.id]: { input: 18_400, output: 5_210, cache_read: 412_300, cache_write: 0, requests: 23 } };

  it('tokens × the prices of the model, in the provider currency; the share of the input from the cache', () => {
    // 18 400 × 0.15 + 5 210 × 0.6 + 412 300 × 0.003 = 7 122.9 per million → $0.0071; 412 300 / 430 700 → 96 %
    expect(sessionMoney(usage, profile, [OR])).toEqual({ money: '$0.0071', cached: 'из кэша 96 %', priced: true, tokens: 435_910, requests: 23 });
    expect(sessionMoney(usage, profile, [provider({ currency: 'RUB', models: [{ ...flash, price: { input: 150, output: 600, cache_read: 3, cache_write: null } }] })])?.money).toBe('7,12 ₽');
  });

  it('the service answers with its own name of the model: counted at the profile model prices; Claude own tokens go by the subscription', () => {
    const own = { 'deepseek-v4-flash': usage[flash.id], 'claude-haiku-4-5-20251001': { input: 9_000_000, output: 9_000_000, cache_read: 0, cache_write: 0, requests: 4 } };
    expect(sessionMoney(own, profile, [OR])).toMatchObject({ money: '$0.0071', cached: 'из кэша 96 %', requests: 23 });
  });

  it('a price not known — the words say so; nothing to count — no line at all', () => {
    const m = sessionMoney({ [kimi.id]: { input: 100, output: 50, cache_read: 0, cache_write: 0, requests: 1 } }, { model: kimi.id, provider: 'or7k2m9q' }, [OR]);
    expect(m).toMatchObject({ money: 'цены не все известны', cached: 'из кэша 0 %', priced: false });
    expect(moneyHint(m!)).toMatch(/^Не у всех токенов известна цена/);
    expect(moneyHint(sessionMoney(usage, profile, [OR])!)).toBe('Деньги сессии по ценам модели у провайдера: 435 910 токенов, 23 ответа.');
    expect(sessionMoney(usage, { model: 'opus' }, [OR])).toBeNull();
    expect(sessionMoney(undefined, profile, [OR])).toBeNull();
    expect(sessionMoney(usage, profile, undefined)).toBeNull();
    expect(sessionMoney(usage, profile, [MISTRAL])).toBeNull();
    expect(sessionMoney({ 'claude-opus-5-5': usage[flash.id] }, profile, [OR])).toBeNull();
  });
});

describe('what the rows say', () => {
  it('a provider: the address and the models, «ключа нет» without a key', () => {
    expect(providerFacts(OR)).toBe('openrouter.ai/api · 2 модели');
    expect(providerFacts(provider({ format: null, key_hint: null, models: [] }))).toMatch(/ · 0 моделей · ключа нет$/);
  });

  it('a model: the window, the prices, the levels', () => {
    expect(windowWords(flash)).toBe('окно 1M · выход 393K');
    expect(windowWords({ context: null, output: 32_000 })).toBe('выход 32K');
    expect(windowWords({ context: 32_000, output: null })).toBe('окно 32K');
    expect(windowWords({ context: null, output: null })).toBe('');
    expect(priceWords(flash.price, 'USD')).toBe('за 1M токенов: вход $0.15 · выход $0.60 · из кэша $0.0030');
    expect(priceWords({ input: 300, output: 1500, cache_read: 30, cache_write: 375 }, 'RUB')).toBe('за 1M токенов: вход 300,00 ₽ · выход 1500,00 ₽ · из кэша 30,00 ₽ · запись в кэш 375,00 ₽');
    expect(priceWords({ input: null, output: null, cache_read: null, cache_write: null }, 'USD')).toBe('цены неизвестны');
    expect(levelWords(flash)).toBe('уровни: без размышлений, низкая, высокая, максимальная · по умолчанию высокая');
    expect(levelWords(kimi)).toBe('');
  });

  it('the check of a model: answered, its levels, the cache, when', () => {
    const at = iso(T0);
    const when = clock(at, T0);
    expect(checkWords(undefined, T0)).toEqual({ tone: 'none', text: 'не проверялась' });
    expect(checkWords({ at, ok: true, levels: [{ level: 'off', ok: true }, { level: 'max', ok: true }], cache: { read: 9850, total: 9920 } }, T0)).toEqual({
      tone: 'ok',
      text: `ответила · уровни ответили · кэш: 99 % входа из кэша · ${when}`,
    });
    expect(checkWords({ at, ok: true, levels: [], cache: { read: 0, total: 8800 } }, T0)).toEqual({ tone: 'warn', text: `ответила · кэш не сработал · ${when}` });
    expect(checkWords({ at, ok: true, levels: [{ level: 'off', ok: false, error: '400' }, { level: 'max', ok: true }] }, T0)).toEqual({
      tone: 'warn',
      text: `ответила · не ответил уровень без размышлений (400) · ${when}`,
    });
    expect(checkWords({ at, ok: false, error: 'сервис ответил 400', levels: [] }, T0)).toEqual({ tone: 'err', text: `не ответила: сервис ответил 400 · ${when}` });
  });

  it('a field by hand wins over the documentation', () => {
    const m = { ...flash, sources: { ...flash.sources, levels: 'docs' as const, price: 'manual' as const }, edited: ['price' as const] };
    expect(fieldMark(m, 'price')).toBe('manual');
    expect(fieldMark(m, 'levels')).toBe('docs');
    expect(fieldMark(m, 'name')).toBeNull();
    expect(fieldMark({ ...m, edited: ['levels'] }, 'levels')).toBe('manual');
  });
});

describe('the form of a model: only what changed goes', () => {
  it('nothing touched — nothing to save', () => {
    expect(draftChanges(flash, modelDraft(flash))).toEqual({ value: {} });
  });

  it('a field changed goes alone; the price goes whole; a level gone takes the default with it', () => {
    const d = modelDraft(flash);
    expect(draftChanges(flash, { ...d, name: ' Flash ' })).toEqual({ value: { name: 'Flash' } });
    expect(draftChanges(flash, { ...d, context: '1M' })).toEqual({ value: { context: 1_000_000 } });
    expect(draftChanges(flash, { ...d, price: { ...d.price, input: '0,2' } })).toEqual({ value: { price: { input: 0.2, output: 0.6, cache_read: 0.003, cache_write: null } } });
    expect(draftChanges(flash, { ...d, levels: ['max', 'off', 'low'] })).toEqual({ value: { levels: ['off', 'low', 'max'], default_level: null } });
    expect(draftChanges(flash, { ...d, default_level: 'max' })).toEqual({ value: { default_level: 'max' } });
    expect(draftChanges(flash, { ...d, output: '' })).toEqual({ value: { output: null } });
  });

  it('what cannot be saved says why', () => {
    const d = modelDraft(flash);
    expect(draftChanges(flash, { ...d, name: '  ' }).error).toMatch(/^Название пустое/);
    expect(draftChanges(flash, { ...d, context: 'много' }).error).toBe('Окно: нужно число токенов, например 200000 или 200K.');
    expect(draftChanges(flash, { ...d, price: { ...d.price, output: '-1' } }).error).toBe('Цена «выход»: цена — число, например 0.15.');
  });

  it('the levels: only those the service gave (T-146); a saved one beyond them only turns off', () => {
    const shown = (f: ReturnType<typeof formLevels>) => f.steps.map((s) => `${s.label}${s.on ? '+' : ''}${s.disabled ? '×' : ''}`);
    // DeepSeek V4.1 Flash at OpenRouter: four, not the seven of the scale
    const own = formLevels(foundLevels(flash), flash.levels, ['high', 'max']);
    expect(shown(own)).toEqual(['без размышлений', 'низкая', 'высокая+', 'максимальная+']);
    expect(own.hint).toBe('Только уровни, что дал сервис; снятый не попадёт в выбор уровня.');
    // set by hand: the service's kept beside them stay on offer
    const byHand = { ...flash, levels: ['max' as const], edited: ['levels' as const], found_levels: flash.levels };
    expect(shown(formLevels(foundLevels(byHand), byHand.levels, byHand.levels))).toEqual(['без размышлений', 'низкая', 'высокая', 'максимальная+']);
    // a level the service does not give, set before: shown while on, can only be turned off
    const alien = formLevels(['low', 'high'], ['low', 'medium', 'xhigh'], ['low', 'medium', 'xhigh']);
    expect(shown(alien)).toEqual(['низкая+', 'средняя+', 'высокая', 'очень высокая+']);
    expect(alien.hint).toBe('Уровней «средняя», «очень высокая» у сервиса нет → сними их.');
    const off = formLevels(['low', 'high'], ['low', 'medium'], ['low']);
    expect(shown(off)).toEqual(['низкая+', 'средняя×', 'высокая']);
    expect(formLevels(['low', 'high'], ['medium'], ['medium']).hint).toBe('Уровня «средняя» у сервиса нет → сними его.');
    // the service gave none (a model added by hand) or they could not be read — the whole scale
    for (const none of [foundLevels(kimi), null]) {
      const all = formLevels(none, [], []);
      expect(all.steps.map((s) => s.value)).toEqual([...THINK_LEVELS]);
      expect(all.steps.some((s) => s.disabled)).toBe(false);
      expect(all.hint).toBe('Сервис уровней не дал → отметь те, что есть у модели.');
    }
    // set by hand before T-146: not known until the list is read
    expect(foundLevels({ ...flash, edited: ['levels'] })).toBeNull();
    const reading = formLevels('reading', ['max'], ['max']);
    expect(shown(reading)).toEqual(['максимальная+']);
    expect(reading.hint).toBe('Читаю уровни сервиса…');
  });

  it('tokens and prices as people type them', () => {
    expect(parseTokens('393K')).toEqual({ value: 393_000 });
    expect(parseTokens('1,5M')).toEqual({ value: 1_500_000 });
    expect(parseTokens('200 000')).toEqual({ value: 200_000 });
    expect(parseTokens('128к')).toEqual({ value: 128_000 });
    expect(parseTokens('')).toEqual({ value: null });
    expect(parseTokens('0').error).toBeDefined();
    expect(parsePrice('$0.15')).toEqual({ value: 0.15 });
    expect(parsePrice('4,2 ₽')).toEqual({ value: 4.2 });
    expect(parsePrice('')).toEqual({ value: null });
    expect(parsePrice('бесплатно').error).toBeDefined();
  });
});

describe('«Добавить модель»: the search over the service list', () => {
  const cat = (id: string, name: string): CatalogModel => ({ id, name, context: null, output: null, price: { input: null, output: null, cache_read: null, cache_write: null }, levels: [] });
  const list = [cat('deepseek/deepseek-v4.1-flash-1017', 'DeepSeek V4.1 Flash'), cat('deepseek/deepseek-v4-pro', 'DeepSeek V4 Pro'), cat('qwen/qwen3.6-coder', 'Qwen3.6 Coder')];

  it('every word in the id or the name, any case; the first `limit`, the rest counted', () => {
    expect(filterCatalog(list, 'DEEPSEEK flash').shown.map((m) => m.id)).toEqual(['deepseek/deepseek-v4.1-flash-1017']);
    expect(filterCatalog(list, 'coder').shown.map((m) => m.name)).toEqual(['Qwen3.6 Coder']);
    expect(filterCatalog(list, '')).toEqual({ shown: list, more: 0 });
    expect(filterCatalog(list, 'deepseek', 1)).toEqual({ shown: [list[0]], more: 1 });
    expect(filterCatalog(list, 'нет такой').shown).toEqual([]);
  });

  it('an id the list does not have is offered by hand; words, an id already added or one of the list are not', () => {
    const have = ['deepseek/deepseek-v4.1-flash-1017'];
    expect(manualModelId(' openai/gpt-5.5:free ', list, have)).toBe('openai/gpt-5.5:free');
    // no list at all (the service gave none): any id
    expect(manualModelId('qwen/qwen3.6-coder', null, have)).toBe('qwen/qwen3.6-coder');
    expect(manualModelId('qwen/qwen3.6-coder', list, have)).toBeNull();
    expect(manualModelId('deepseek/deepseek-v4.1-flash-1017', null, have)).toBeNull();
    expect(manualModelId('deepseek flash', list, have)).toBeNull();
    expect(manualModelId('', list, have)).toBeNull();
    expect(manualModelId('-bad', list, have)).toBeNull();
    expect(manualModelId('a'.repeat(161), null, [])).toBeNull();
  });
});

describe('«Поставщики» of a model (T-141)', () => {
  const ep = (tag: string, o: Partial<ProviderEndpoint> = {}): ProviderEndpoint => ({
    tag,
    name: 'Wafer',
    quantization: 'mxfp4',
    context: 1048576,
    output: 943718,
    price: { input: 0.066, output: 0.5, cache_read: 0.0065, cache_write: null },
    uptime: 99.6,
    down: false,
    tools: true,
    reasoning: true,
    cache: true,
    ...o,
  });

  it('a supplier: its variant, its facts in one line, the quantization not twice', () => {
    expect(endpointVariant('wafer/mxfp4')).toBe('mxfp4');
    expect(endpointVariant('deepinfra/fp8/flex')).toBe('fp8/flex');
    expect(endpointVariant('deepseek')).toBe('');
    expect(endpointFacts(ep('wafer/mxfp4'))).toBe('вход $0.066 · выход $0.50 · из кэша $0.0065 · окно 1M · ответ до 944K · отвечает 100 %');
    expect(endpointFacts(ep('wafer/us', { price: { input: 0.038, output: 0.5, cache_read: null, cache_write: null }, uptime: null }))).toBe('вход $0.038 · выход $0.50 · окно 1M · ответ до 944K · mxfp4');
  });

  it('a supplier agents cannot work on, or one failing now — the words why', () => {
    expect(endpointWarning(ep('a', { tools: false }))).toBe('не умеет вызывать инструменты — агенты на нём не работают');
    expect(endpointWarning(ep('a', { down: true }))).toBe('сейчас сбоит');
    expect(endpointWarning(ep('a'))).toBeNull();
  });

  it('the order of the ticked: as the list shows them; a tag the list lost — last', () => {
    const list = [ep('open-inference/fp4'), ep('wafer/us'), ep('wafer/mxfp4')];
    expect(routeOrder(list, new Set(['wafer/mxfp4', 'open-inference/fp4']))).toEqual(['open-inference/fp4', 'wafer/mxfp4']);
    expect(routeOrder(list, new Set(['gone/x', 'wafer/us']))).toEqual(['wafer/us', 'gone/x']);
  });

  it('the line of the model row', () => {
    expect(routeWords(undefined, 'OpenRouter')).toBe('Поставщик: любой — выбирает OpenRouter');
    expect(routeWords({ order: ['wafer/mxfp4'], fallbacks: false }, 'OpenRouter')).toBe('Поставщик: wafer/mxfp4 · только он');
    expect(routeWords({ order: ['wafer/mxfp4', 'deepseek'], fallbacks: true }, 'OpenRouter')).toBe('Поставщики: wafer/mxfp4, deepseek · если не ответят — любой другой');
  });

  it("the session's profile: the person's own, else a provider's model once the providers are read", () => {
    const p: Provider = {
      id: 'or000001',
      name: 'OpenRouter',
      base_url: 'https://openrouter.ai/api',
      service: 'openrouter',
      format: 'anthropic',
      key_hint: 'sk-or-v1-…a1b2',
      currency: 'USD',
      proxy: false,
      sticky: false,
      strict: false,
      body: {},
      headers: {},
      models: [flash],
      missing: [],
      notes: [],
      checked_at: null,
    };
    const own: ModelProfile = { id: 'abcd1234', name: 'Свой', model: 'opus', prompt: 'x' };
    const auto = providerModelProfileId(p.id, flash.id);
    expect(isProviderModelId(auto)).toBe(true);
    expect(isProviderModelId('abcd1234')).toBe(false);
    expect(sessionProfile('abcd1234', [own], undefined)).toBe(own);
    expect(sessionProfile(auto, [own], undefined)).toBeUndefined();
    expect(sessionProfile(auto, [own], [p])).toEqual({ id: auto, name: 'DeepSeek V4.1 Flash', model: flash.id, prompt: '', provider: p.id });
    expect(sessionProfile(undefined, [own], [p])).toBeUndefined();
  });
});

describe('a run of «Пояснить нейронке» by its words (T-143)', () => {
  it('the first line with words, cut with «…»', () => {
    expect(aiTitle('\n  хочу OpenRouter  \nмодель такая')).toBe('хочу OpenRouter');
    const long = 'а'.repeat(AI_TITLE_MAX + 5);
    expect(aiTitle(long)).toHaveLength(AI_TITLE_MAX);
    expect(aiTitle(long).endsWith('…')).toBe(true);
    expect(aiTitle('   ')).toBe('');
  });
});

describe('multi-agent model profiles in UI helpers (T-283)', () => {
  const CLAUDE: ModelOption[] = [{ value: 'opus', name: 'Opus 5.5', resolved: 'claude-opus-5-5', efforts: ['low', 'medium', 'high'] }];
  const CODEX: CodexModel[] = [
    { value: 'gpt-5.3-codex', name: 'GPT-5.3 Codex', description: '', efforts: ['low', 'medium', 'high', 'xhigh'], default_effort: 'high', is_default: true },
    { value: 'deepseek/deepseek-v4', name: 'DeepSeek V4', description: '', efforts: ['none', 'low', 'high'], default_effort: 'high', is_default: false, provider: 'or000001', provider_name: 'OpenRouter' },
  ];
  const AGY: AgyModel[] = [
    { id: 'gemini-4-neon', name: 'Gemini 4 Neon', efforts: ['low', 'medium', 'high', 'xhigh'], default_effort: 'high', group: 'Gemini' },
    { id: 'gpt-oss-120b-medium', name: 'GPT-OSS 120B (Medium)', efforts: [], group: 'Claude и GPT' },
    { id: flash.id, name: 'DeepSeek V4.1 Flash', efforts: ['low', 'high', 'max'], default_effort: 'high', provider: 'or000001', provider_name: 'OpenRouter' },
  ];
  const OR: Provider = {
    id: 'or000001',
    name: 'OpenRouter',
    base_url: 'https://openrouter.ai/api',
    service: 'openrouter',
    format: 'anthropic',
    key_hint: 'sk-or-…1234',
    currency: 'USD',
    proxy: false,
    sticky: false,
    strict: false,
    body: {},
    headers: {},
    models: [flash],
    missing: [],
    notes: [],
    checked_at: null,
  };

  it('profileModelGroups includes Claude Code, Codex, Antigravity and QED providers for all three agents (T-283, T-303)', () => {
    const groups = profileModelGroups(CLAUDE, [OR], CODEX, AGY);
    expect(groups.map((g) => g.label)).toEqual([
      'Claude Code',
      'Codex',
      'Antigravity · Gemini',
      'Antigravity · Claude и GPT',
      'OpenRouter · Claude Code',
      'OpenRouter · Codex',
      'OpenRouter · Antigravity',
    ]);
    // choiceValue / parseChoice roundtrip preserves agent for Codex & Antigravity and stays 2-tuple for Claude
    const cCodex = { agent: 'codex' as const, provider: null, model: 'gpt-5.3-codex' };
    const cAgy = { agent: 'antigravity' as const, provider: null, model: 'gemini-4-neon' };
    const cAgyProv = { agent: 'antigravity' as const, provider: 'or000001', model: flash.id };
    const cClaude = { provider: 'or000001', model: flash.id };
    expect(parseChoice(choiceValue(cCodex))).toEqual(cCodex);
    expect(parseChoice(choiceValue(cAgy))).toEqual(cAgy);
    expect(parseChoice(choiceValue(cAgyProv))).toEqual(cAgyProv);
    expect(parseChoice(choiceValue(cClaude))).toEqual(cClaude);
  });

  it('profileLevels and profileHintWords resolve Codex and Antigravity models (including QED providers) and levels', () => {
    expect(profileLevels({ agent: 'codex', provider: null, model: 'gpt-5.3-codex' }, CLAUDE, [OR], CODEX, AGY)).toEqual({
      levels: ['low', 'medium', 'high', 'xhigh'],
      none: 'как у модели по умолчанию (высокая)',
      empty: false,
    });
    expect(profileLevels({ agent: 'antigravity', provider: null, model: 'gpt-oss-120b-medium' }, CLAUDE, [OR], CODEX, AGY)).toEqual({
      levels: [],
      none: 'у этой модели глубины нет',
      empty: true,
    });
    expect(profileLevels({ agent: 'antigravity', provider: 'or000001', model: flash.id }, CLAUDE, [OR], CODEX, AGY)).toEqual({
      levels: ['low', 'high', 'max'],
      none: 'как у модели по умолчанию (высокая)',
      empty: false,
    });
    const pCodex: ModelProfile = { id: 'p1', name: 'C', agent: 'codex', model: 'gpt-5.3-codex', level: 'xhigh', prompt: 'Правило' };
    const pAgy: ModelProfile = { id: 'p2', name: 'A', agent: 'antigravity', model: 'gemini-4-neon', level: 'low', prompt: '' };
    const pAgyProv: ModelProfile = { id: 'p3', name: 'AP', agent: 'antigravity', provider: 'or000001', model: flash.id, level: 'max', prompt: '' };
    expect(profileHintWords(pCodex, CLAUDE, [OR], CODEX, AGY)).toBe('GPT-5.3 Codex · Codex · очень высокая');
    expect(profileHintWords(pAgy, CLAUDE, [OR], CODEX, AGY)).toBe('Gemini 4 Neon · Antigravity · низкая');
    expect(profileHintWords(pAgyProv, CLAUDE, [OR], CODEX, AGY)).toBe('DeepSeek V4.1 Flash · Antigravity · OpenRouter · максимальная');
  });
});

describe('token pool UI helpers (T-417)', () => {
  it('formats key counts, availability, cooldown countdown, split hints, and bulk line count', () => {
    expect(keysCount(0)).toBe('Нет ключей');
    expect(keysCount(1)).toBe('1 ключ');
    expect(keysCount(2)).toBe('2 ключа');
    expect(keysCount(5)).toBe('5 ключей');

    const p = provider({
      keys: [
        { id: 'k1', label: 'Основной', hint: 'oc_sk_…1111', enabled: true, added_at: iso(T0) },
        { id: 'k2', label: 'Рабочий', hint: 'oc_sk_…2222', enabled: true, added_at: iso(T0) },
        { id: 'k3', label: 'Выключен', hint: 'oc_sk_…3333', enabled: false, added_at: iso(T0) },
      ],
    });
    const rt = {
      provider: p.id,
      active_key: 'k1',
      keys: [
        { id: 'k1', status: 'active' as const, cooldown_until: null, last_error: null, last_error_status: null, last_used_at: null, requests: 5, errors: 0, in_flight: 0, usage: [{ kind: 'five_hour' as const, used: 42, resets_at: null, status: 'ok' as const }, { kind: 'weekly' as const, used: 18, resets_at: null, status: 'ok' as const }] },
        { id: 'k2', status: 'cooldown' as const, cooldown_until: iso(T0 + 185_000), last_error: '429', last_error_status: 429, last_used_at: null, requests: 2, errors: 1, in_flight: 0 },
        { id: 'k3', status: 'disabled' as const, cooldown_until: null, last_error: null, last_error_status: null, last_used_at: null, requests: 0, errors: 0, in_flight: 0 },
      ],
      events: [],
    };
    expect(availableKeysCount(p, rt, T0)).toEqual({ available: 1, enabled: 2, total: 3, blocked: 1 });
    expect(formatCooldownShort(iso(T0 + 45_000), T0)).toBe('45 с');
    expect(formatCooldownShort(iso(T0 + 185_000), T0)).toBe('4 мин');
    expect(formatCooldownShort(iso(T0 + 4500_000), T0)).toBe('1 ч 15 мин');

    expect(keyStatusInfo(p.keys![0], rt.keys[0], { now: T0 })).toMatchObject({ label: 'Активен', tone: 'ok', usageNote: '5 ч 42% · нед 18%' });
    expect(keyStatusInfo(p.keys![1], rt.keys[1], { now: T0 })).toMatchObject({ label: 'Пауза 4 мин', tone: 'warn' });
    expect(keyStatusInfo(p.keys![2], rt.keys[2], { now: T0 })).toMatchObject({ label: 'Выключен', tone: 'plain' });
    expect(
      keyStatusInfo(
        p.keys![0],
        { ...rt.keys[0], status: 'ready', sessions: 2 },
        { isSessionMode: true, now: T0 },
      ),
    ).toMatchObject({ label: '2 сессии', tone: 'ok' });

    expect(splitHint('sk-or-v1-…a1b2')).toEqual({ prefix: 'sk-or-v1-', tail: '…a1b2' });
    expect(countBulkKeyLines('\n  Акк 1 | sk-1111 \n\n sk-2222 \n')).toBe(2);

    expect(providerRowStatus(p, rt, false, T0)).toEqual({ dot: 'ok', problem: null });
    expect(providerRowStatus(provider({ key_hint: null, keys: [] }), null, false, T0)).toEqual({ dot: 'empty', problem: 'Нет ключей' });
  });
});
