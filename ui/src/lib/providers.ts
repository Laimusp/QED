/**
 * Model providers on the board (T-134, ui/design/providers.md): what a settings row says about a provider and its
 * models, the checks of «Свои параметры запроса» and of the model form, the models a profile may take, the money of a
 * session on a provider. Pure functions, `now` is a parameter — tests pin the clock.
 */
import {
  AGY_EFFORTS,
  CODEX_EFFORTS,
  EFFORT_LEVELS,
  MODEL_FIELDS,
  PROVIDER_EXTRA_MAX,
  THINK_LEVELS,
  choosableLevels,
  effectiveKeys,
  profileAgent,
  profileLayoutSwitch,
  profilePromptMode,
  profileSendMode,
  sessionFormatReady,
  usageMoney,
  type AgentKind,
  type AgyModel,
  type CatalogModel,
  type ChatUsage,
  type CodexModel,
  type ModelCheck,
  type ModelField,
  type ModelOption,
  type ModelPrice,
  type ModelProfile,
  type PriceCurrency,
  type ProfileLevel,
  type Provider,
  type ProviderEndpoint,
  type ProviderKeyMeta,
  type ProviderKeyRuntime,
  type ProviderModel,
  type ProviderPoolSnapshot,
  type ProviderRoute,
  type ProviderUsageWindow,
  type ThinkLevel,
  providerModelProfiles,
} from '@shared/api';
import { AGENT_LABEL, PROFILE_PROMPT_MODE_LABEL, PROFILE_SEND_MODE_LABEL, PROVIDER_KEY_STATUS_LABEL, THINK_LEVEL_LABEL, modelLabel, moneyLabel, plural, profileLevelLabel, tokensLabel } from '@shared/labels';
import { agyModelGroupsOf, agyModelOf, agyProviderGroups } from './agy';
import { codexModelOf, codexProviderGroups } from './codex';
import { clock } from './time';

/** A line of words for a hint: a sentence starts with a capital. */
export const sentence = (s: string): string => (s ? s.charAt(0).toUpperCase() + s.slice(1) : s);

/** The longest title of a run of «Пояснить нейронке» (its words' first line). */
export const AI_TITLE_MAX = 60;

/** A run of «Пояснить нейронке» by its words (T-143): the first line that has any, cut at `AI_TITLE_MAX` with «…». */
export function aiTitle(text: string): string {
  const first = text.split(/\r?\n/).map((l) => l.trim()).find(Boolean) ?? '';
  return first.length > AI_TITLE_MAX ? `${first.slice(0, AI_TITLE_MAX - 1).trimEnd()}…` : first;
}

/** «4 модели» */
export const modelsCount = (n: number): string => `${n} ${plural(n, ['модель', 'модели', 'моделей'])}`;

/** A session can start on the provider: Anthropic's format directly, OpenAI's through the server's translator (T-139). */
export const sessionReady = (p: Pick<Provider, 'format' | 'service'>): boolean => sessionFormatReady(p);

/** The address as a person reads it: without `https://` and the slash at the end. */
export const shortAddress = (url: string): string => url.replace(/^https?:\/\//i, '').replace(/\/+$/, '');

/**
 * What a provider's row says under its name (T-300): its address and how many models, «ключа нет» when it has none.
 * The key is in the open provider; a format not found yet has its own line.
 */
export function providerFacts(p: Provider): string {
  const facts = `${shortAddress(p.base_url)} · ${modelsCount(p.models.length)}`;
  return p.key_hint ? facts : `${facts} · ключа нет`;
}

// ---------- «Свои параметры запроса» ------------------------------------------------------------------------------

export type ExtraKind = 'body' | 'headers';
export type Parsed<T> = { value: T; error?: undefined } | { error: string; value?: undefined };

/** A header's name as HTTP takes it (RFC 9110 token). */
const HEADER_NAME_RE = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;

/**
 * Where or how the JSON broke, in words (V8's message is English): «… at position 12 (line 2 column 5)», «… at position
 * 12», «Unexpected token '}', "…" is not valid JSON», «Unexpected end of JSON input»; '' — nothing to say.
 */
function brokeAt(text: string, message: string): string {
  const lc = /line (\d+) column (\d+)/.exec(message);
  if (lc) return `строка ${lc[1]}, знак ${lc[2]}`;
  const pos = /position (\d+)/.exec(message);
  if (pos) {
    const before = text.slice(0, Number(pos[1]));
    return `строка ${before.split('\n').length}, знак ${before.length - before.lastIndexOf('\n')}`;
  }
  const token = /Unexpected token '(.{1,8}?)'/.exec(message);
  if (token) return `лишний знак «${token[1]}»`;
  if (/Unexpected end/i.test(message)) return 'текст оборвался';
  return '';
}

/**
 * The text of a «Свои параметры запроса» field → the object the server keeps. Empty — none ({}). JSON of an object only;
 * the headers' values are strings and their names HTTP tokens; the JSON at most PROVIDER_EXTRA_MAX characters.
 */
export function parseExtra(text: string, kind: ExtraKind): Parsed<Record<string, unknown>> {
  const t = text.trim();
  if (!t) return { value: {} };
  let v: unknown;
  try {
    v = JSON.parse(t);
  } catch (e) {
    const at = brokeAt(t, (e as Error).message);
    return { error: `Не JSON${at ? ` (${at})` : ''} → проверь кавычки, запятые и скобки.` };
  }
  if (v === null || typeof v !== 'object' || Array.isArray(v)) return { error: 'Это не объект → нужны фигурные скобки: {"имя": значение}.' };
  const obj = v as Record<string, unknown>;
  if (kind === 'headers') {
    for (const [name, value] of Object.entries(obj)) {
      if (!HEADER_NAME_RE.test(name)) return { error: `Имя заголовка «${name}» с недопустимыми знаками → только латиница, цифры и дефис.` };
      if (typeof value !== 'string') return { error: `Заголовок «${name}»: значение не строка → возьми его в кавычки.` };
    }
  }
  if (JSON.stringify(obj).length > PROVIDER_EXTRA_MAX) return { error: `Длиннее ${PROVIDER_EXTRA_MAX.toLocaleString('ru-RU')} знаков → сократи.` };
  return { value: obj };
}

/** The object as the field shows it: '' — none. */
export const extraText = (obj: Record<string, unknown>): string => (Object.keys(obj).length ? JSON.stringify(obj, null, 2) : '');

/** One line for the closed row: compact JSON, cut at `max`; '' — none. */
export function extraLine(obj: Record<string, unknown>, max = 72): string {
  if (!Object.keys(obj).length) return '';
  const s = JSON.stringify(obj);
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

// ---------- a model of a provider -------------------------------------------------------------------------------

/** The levels in the order of the scale, shallow → deep, each once. */
export const sortLevels = (levels: Iterable<ThinkLevel>): ThinkLevel[] => {
  const have = new Set(levels);
  return THINK_LEVELS.filter((l) => have.has(l));
};

/** «окно 1M · выход 393K» */
export const windowWords = (m: Pick<ProviderModel, 'context' | 'output'>): string =>
  [m.context != null && `окно ${tokensLabel(m.context)}`, m.output != null && `выход ${tokensLabel(m.output)}`].filter(Boolean).join(' · ');

const price = (n: number | null, currency: PriceCurrency) => (n == null ? '?' : moneyLabel(n, currency));

/** «за 1M токенов: вход $0.15 · выход $0.60 · из кэша $0.0030»; nothing known — «цены неизвестны». */
export function priceWords(p: ModelPrice, currency: PriceCurrency): string {
  if (p.input == null && p.output == null && p.cache_read == null && p.cache_write == null) return 'цены неизвестны';
  const parts = [`вход ${price(p.input, currency)}`, `выход ${price(p.output, currency)}`, `из кэша ${price(p.cache_read, currency)}`];
  if (p.cache_write != null) parts.push(`запись в кэш ${price(p.cache_write, currency)}`);
  return `за 1M токенов: ${parts.join(' · ')}`;
}

/** Only report levels when the service or the person actually specified them. */
export function levelWords(m: Pick<ProviderModel, 'levels' | 'default_level'>): string {
  if (!m.levels.length) return '';
  const list = m.levels.map((l) => THINK_LEVEL_LABEL[l]).join(', ');
  return `уровни: ${list}${m.default_level ? ` · по умолчанию ${THINK_LEVEL_LABEL[m.default_level]}` : ''}`;
}

export type CheckTone = 'none' | 'ok' | 'warn' | 'err';

/** The last «Проверить» of a model in one line: answered, its levels, the cache, when. */
export function checkWords(c: ModelCheck | undefined, now: number = Date.now()): { tone: CheckTone; text: string } {
  if (!c) return { tone: 'none', text: 'не проверялась' };
  const when = clock(c.at, now);
  const tail = when ? ` · ${when}` : '';
  if (!c.ok) return { tone: 'err', text: `не ответила: ${c.error || 'без объяснения'}${tail}` };
  const parts = ['ответила'];
  let tone: CheckTone = 'ok';
  const failed = c.levels.filter((l) => !l.ok);
  if (failed.length) {
    tone = 'warn';
    const names = failed.map((l) => THINK_LEVEL_LABEL[l.level]).join(', ');
    parts.push(`${failed.length > 1 ? 'не ответили уровни' : 'не ответил уровень'} ${names}${failed[0].error ? ` (${failed[0].error})` : ''}`);
  } else if (c.levels.length) parts.push('уровни ответили');
  if (c.cache && c.cache.total > 0) {
    if (c.cache.read > 0) parts.push(`кэш: ${Math.round((c.cache.read / c.cache.total) * 100)} % входа из кэша`);
    else {
      parts.push('кэш не сработал');
      tone = 'warn';
    }
  }
  return { tone, text: `${parts.join(' · ')}${tail}` };
}

/** How a field of a model is marked: set by hand (with «вернуть»), or filled from the documentation and not checked yet. */
export type FieldMark = 'manual' | 'docs';

/** The mark of `field`: by hand wins over the documentation; none — null. */
export function fieldMark(m: Pick<ProviderModel, 'sources' | 'edited'>, field: ModelField): FieldMark | null {
  if (m.edited.includes(field)) return 'manual';
  return m.sources[field] === 'docs' ? 'docs' : null;
}

// ---------- the form of a model («Изменить») ----------------------------------------------------------------------

/** What the form edits: the text of each field as typed. */
export interface ModelDraft {
  name: string;
  context: string;
  output: string;
  price: Record<keyof ModelPrice, string>;
  levels: ThinkLevel[];
  default_level: ThinkLevel | null;
}

const numText = (n: number | null) => (n == null ? '' : String(n));

export function modelDraft(m: ProviderModel): ModelDraft {
  return {
    name: m.name,
    context: numText(m.context),
    output: numText(m.output),
    price: { input: numText(m.price.input), output: numText(m.price.output), cache_read: numText(m.price.cache_read), cache_write: numText(m.price.cache_write) },
    levels: [...m.levels],
    default_level: m.default_level,
  };
}

/** Tokens as typed: «1048576», «393K», «1M», «1,5M»; '' — not known (null). */
export function parseTokens(text: string): Parsed<number | null> {
  const t = text.trim().replace(/\s+/g, '').replace(',', '.');
  if (!t) return { value: null };
  const m = /^(\d+(?:\.\d+)?)([kкmм]?)$/i.exec(t);
  if (!m) return { error: 'нужно число токенов, например 200000 или 200K' };
  const unit = m[2].toLowerCase();
  const n = Math.round(Number(m[1]) * (unit === 'k' || unit === 'к' ? 1000 : unit === 'm' || unit === 'м' ? 1_000_000 : 1));
  if (!Number.isSafeInteger(n) || n <= 0) return { error: 'нужно число токенов больше нуля' };
  return { value: n };
}

/** A price for 1M tokens as typed: «0.15», «0,15», «$0.15»; '' — not known (null). */
export function parsePrice(text: string): Parsed<number | null> {
  const t = text.trim().replace(/^[$₽¥]\s*|\s*[$₽¥]$/g, '').replace(',', '.');
  if (!t) return { value: null };
  if (!/^\d+(?:\.\d+)?$/.test(t)) return { error: 'цена — число, например 0.15' };
  return { value: Number(t) };
}

const PRICE_WORD: Record<keyof ModelPrice, string> = { input: 'вход', output: 'выход', cache_read: 'из кэша', cache_write: 'запись в кэш' };

/**
 * The fields the form changed (only those: an untouched field must not turn «вписано вручную»), or why it cannot be
 * saved. A default level the levels no longer have goes to null.
 */
export function draftChanges(m: ProviderModel, d: ModelDraft): Parsed<Partial<Pick<ProviderModel, ModelField>>> {
  const set: Partial<Pick<ProviderModel, ModelField>> = {};
  const name = d.name.trim();
  if (!name) return { error: 'Название пустое → впиши, как модель называть в меню.' };
  if (name.length > 60) return { error: 'Название длиннее 60 знаков → сократи.' };
  if (name !== m.name) set.name = name;
  for (const f of ['context', 'output'] as const) {
    const r = parseTokens(d[f]);
    if (r.error !== undefined) return { error: `${f === 'context' ? 'Окно' : 'Выход'}: ${r.error}.` };
    if (r.value !== m[f]) set[f] = r.value;
  }
  const next: ModelPrice = { ...m.price };
  for (const k of Object.keys(PRICE_WORD) as (keyof ModelPrice)[]) {
    const r = parsePrice(d.price[k]);
    if (r.error !== undefined) return { error: `Цена «${PRICE_WORD[k]}»: ${r.error}.` };
    next[k] = r.value;
  }
  if ((Object.keys(next) as (keyof ModelPrice)[]).some((k) => next[k] !== m.price[k])) set.price = next;
  const levels = sortLevels(d.levels);
  if (levels.join() !== sortLevels(m.levels).join()) set.levels = levels;
  const def = d.default_level && levels.includes(d.default_level) ? d.default_level : null;
  if (def !== m.default_level) set.default_level = def;
  return { value: set };
}

/** The fields of a model in their order (MODEL_FIELDS): what «вернуть» names. */
export const editedFields = (m: Pick<ProviderModel, 'edited'>): ModelField[] => MODEL_FIELDS.filter((f) => m.edited.includes(f));

// ---------- «Добавить модель» -------------------------------------------------------------------------------------

/** Rows of the service's list on screen at once: the rest — by the search. */
export const CATALOG_SHOWN = 50;

/** The models of the list whose id or name holds every word of `query` (any case), in the list's order; the first `limit`. */
export function filterCatalog(models: readonly CatalogModel[], query: string, limit = CATALOG_SHOWN): { shown: CatalogModel[]; more: number } {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  const hit = words.length ? models.filter((m) => words.every((w) => `${m.id} ${m.name}`.toLowerCase().includes(w))) : models;
  return { shown: hit.slice(0, limit), more: Math.max(0, hit.length - limit) };
}

/** A model id the server takes by hand (a model the service's list does not have). */
export const MODEL_ID_RE = /^[A-Za-z0-9~][\w.:@/+~-]{0,159}$/;

/**
 * What «Добавить вручную» would add for the search `query`: the typed id when it is one (no spaces, the server's form),
 * the list holds no model of exactly that id and the provider has none; null — no such row.
 */
export function manualModelId(query: string, list: readonly CatalogModel[] | null, have: readonly string[]): string | null {
  const id = query.trim();
  if (!MODEL_ID_RE.test(id) || have.includes(id)) return null;
  return list?.some((m) => m.id === id) ? null : id;
}

/** «1M · $0.15 / $0.60» — what a row of the list says on the right. */
export function catalogFacts(m: CatalogModel, currency: PriceCurrency): string {
  const p = m.price.input == null && m.price.output == null ? 'цена неизвестна' : `${price(m.price.input, currency)} / ${price(m.price.output, currency)}`;
  return `${tokensLabel(m.context)} · ${p}`;
}

// ---------- the suppliers of a model (T-141) ----------------------------------------------------------------------

/** «mxfp4», «us», «fp8/flex» — what tells two endpoints of one supplier apart; '' — the supplier's only one. */
export const endpointVariant = (tag: string): string => tag.split('/').slice(1).join('/');

/** «вход $0.066 · выход $0.50 · из кэша $0.0065 · окно 1M · выход 943K · mxfp4 · отвечает 100 %» — a supplier's facts. */
export function endpointFacts(e: ProviderEndpoint): string {
  // suppliers of one model differ by fractions of a cent: three digits under 10 cents, four under one
  const usd = (n: number | null) => (n == null ? '?' : `$${n.toFixed(n !== 0 && n < 0.01 ? 4 : n < 0.1 ? 3 : 2)}`);
  const parts = [`вход ${usd(e.price.input)}`, `выход ${usd(e.price.output)}`];
  if (e.price.cache_read != null) parts.push(`из кэша ${usd(e.price.cache_read)}`);
  parts.push(`окно ${tokensLabel(e.context)}`, `ответ до ${tokensLabel(e.output)}`);
  if (e.quantization && e.quantization !== endpointVariant(e.tag)) parts.push(e.quantization);
  if (e.uptime != null) parts.push(`отвечает ${Math.round(e.uptime)} %`);
  return parts.join(' · ');
}

/** Why a supplier is not offered or is risky, in words; null — fine. */
export function endpointWarning(e: ProviderEndpoint): string | null {
  if (!e.tools) return 'не умеет вызывать инструменты — агенты на нём не работают';
  if (e.down) return 'сейчас сбоит';
  return null;
}

/** The tags of `chosen` in the order of the list shown (cheapest first): the first is tried first. */
export function routeOrder(endpoints: readonly ProviderEndpoint[], chosen: ReadonlySet<string>): string[] {
  const out = endpoints.filter((e) => chosen.has(e.tag)).map((e) => e.tag);
  // a tag of the route the list no longer has (the service dropped it) stays at the end
  for (const t of chosen) if (!out.includes(t)) out.push(t);
  return out;
}

/** The line of a model's row: who serves it. */
export function routeWords(route: ProviderRoute | undefined, service: string): string {
  if (!route?.order.length) return `Поставщик: любой — выбирает ${service}`;
  const many = route.order.length > 1;
  const tail = route.fallbacks ? `если ${many ? 'не ответят' : 'не ответит'} — любой другой` : many ? 'только они' : 'только он';
  return `${many ? 'Поставщики' : 'Поставщик'}: ${route.order.join(', ')} · ${tail}`;
}

/**
 * The profile a session is on: the person's own, else a model of a provider chosen in the chat without one (T-141);
 * undefined — none, or not read yet.
 */
export function sessionProfile(id: string | undefined, profiles: readonly ModelProfile[] | undefined, providers: readonly Provider[] | undefined): ModelProfile | undefined {
  if (!id) return undefined;
  return profiles?.find((p) => p.id === id) ?? (providers ? providerModelProfiles(providers).find((p) => p.id === id) : undefined);
}

/** A session's profile id is a provider's model (T-141): the providers are needed to name it. */
export const isProviderModelId = (id: string | undefined): boolean => !!id && id.startsWith('m-');

// ---------- profiles ----------------------------------------------------------------------------------------------

/** A choice of the profile's model: a model of Claude Code, Codex, Antigravity or a QED provider. */
export interface ModelChoice {
  /** absent — Claude Code */
  agent?: AgentKind;
  provider: string | null;
  model: string;
}

export const choiceAgent = (c: Pick<ModelChoice, 'agent'>): AgentKind => c.agent ?? 'claude';

/** One <option> value for a choice: model ids hold «/» and «:», so the tuple goes as JSON. */
export const choiceValue = (c: ModelChoice): string => {
  const a = choiceAgent(c);
  return a === 'claude' ? JSON.stringify([c.provider, c.model]) : JSON.stringify([a, c.provider, c.model]);
};

export function parseChoice(value: string): ModelChoice | null {
  try {
    const v: unknown = JSON.parse(value);
    if (Array.isArray(v) && v.length === 2 && (v[0] === null || typeof v[0] === 'string') && typeof v[1] === 'string') return { provider: v[0], model: v[1] };
    if (Array.isArray(v) && v.length === 3 && (v[0] === 'claude' || v[0] === 'codex' || v[0] === 'antigravity') && (v[1] === null || typeof v[1] === 'string') && typeof v[2] === 'string') {
      return v[0] === 'claude' ? { provider: v[1], model: v[2] } : { agent: v[0], provider: v[1], model: v[2] };
    }
  } catch {
    /* not ours */
  }
  return null;
}

export interface ModelChoiceGroup {
  /** null — Claude Code's latest models, shown without a group label when no other agents are listed */
  label: string | null;
  options: { value: string; label: string }[];
}

/**
 * What a profile may run on: Claude Code's models (latest, then «Прежние версии»), Codex's own models, Antigravity's
 * families, then QED providers reachable by Claude Code, Codex, and Antigravity.
 */
export function profileModelGroups(
  models: readonly ModelOption[],
  providers: readonly Provider[],
  codexModels: readonly CodexModel[] = [],
  agyModels: readonly AgyModel[] = [],
): ModelChoiceGroup[] {
  const pinned = (m: ModelOption) => m.resolved !== '' && m.value === m.resolved;
  const codexOwn = codexModels.filter((m) => !m.provider);
  const codexProv = codexProviderGroups(codexModels);
  const agyGroups = agyModelGroupsOf(agyModels);
  const agyProv = agyProviderGroups(agyModels);
  const multi = codexOwn.length > 0 || codexProv.length > 0 || agyModels.length > 0;
  const otherProvIds = new Set([...codexProv.map((g) => g.id), ...agyProv.map((g) => g.id)]);
  const groups: ModelChoiceGroup[] = [
    { label: multi ? 'Claude Code' : null, options: models.filter((m) => !pinned(m)).map((m) => ({ value: choiceValue({ provider: null, model: m.value }), label: modelLabel(m.value, models) })) },
    { label: multi ? 'Claude Code · Прежние версии' : 'Прежние версии', options: models.filter(pinned).map((m) => ({ value: choiceValue({ provider: null, model: m.value }), label: m.name })) },
  ];
  if (codexOwn.length) {
    groups.push({
      label: 'Codex',
      options: codexOwn.map((m) => ({ value: choiceValue({ agent: 'codex', provider: null, model: m.value }), label: `${m.name} · Codex` })),
    });
  }
  for (const g of agyGroups) {
    groups.push({
      label: g.name ? `Antigravity · ${g.name}` : 'Antigravity',
      options: g.models.map((m) => ({ value: choiceValue({ agent: 'antigravity', provider: null, model: m.id }), label: `${m.name} · Antigravity` })),
    });
  }
  for (const p of providers) {
    if (!sessionReady(p)) continue;
    const both = otherProvIds.has(p.id);
    // the provider in the option's words too: the closed choice shows the option alone, and two providers may sell one model
    groups.push({
      label: both ? `${p.name} · Claude Code` : p.name,
      options: p.models.map((m) => ({
        value: choiceValue({ provider: p.id, model: m.id }),
        label: both ? `${m.name} · ${p.name} (Claude Code)` : `${m.name} · ${p.name}`,
      })),
    });
  }
  for (const g of codexProv) {
    groups.push({
      label: `${g.name} · Codex`,
      options: g.models.map((m) => ({
        value: choiceValue({ agent: 'codex', provider: g.id, model: m.value }),
        label: `${m.name} · ${g.name} (Codex)`,
      })),
    });
  }
  for (const g of agyProv) {
    groups.push({
      label: `${g.name} · Antigravity`,
      options: g.models.map((m) => ({
        value: choiceValue({ agent: 'antigravity', provider: g.id, model: m.id }),
        label: `${m.name} · ${g.name} (Antigravity)`,
      })),
    });
  }
  return groups.filter((g) => g.options.length > 0);
}

/** The model of a provider a profile names; undefined — no such provider or model (any more, or not read yet). */
export function providerModelOf(choice: ModelChoice, providers: readonly Provider[] | undefined): { provider: Provider; model: ProviderModel } | undefined {
  if (!choice.provider) return undefined;
  const provider = providers?.find((p) => p.id === choice.provider);
  const model = provider?.models.find((m) => m.id === choice.model);
  return provider && model ? { provider, model } : undefined;
}

/**
 * The thinking levels a profile may choose for its model, and what «none» (null) means: Claude Code, Codex,
 * Antigravity, or a QED provider model. `empty` — no level to choose (the model has none).
 */
export function profileLevels(
  choice: ModelChoice,
  models: readonly ModelOption[],
  providers: readonly Provider[] | undefined,
  codexModels?: readonly CodexModel[],
  agyModels?: readonly AgyModel[],
): { levels: ProfileLevel[]; none: string; empty: boolean } {
  const agent = choiceAgent(choice);
  if (agent === 'codex') {
    const m = codexModels ? codexModelOf(choice.model, codexModels, choice.provider) : undefined;
    if (m) {
      const levels = CODEX_EFFORTS.filter((l) => m.efforts.includes(l));
      if (!levels.length) return { levels: [], none: 'у этой модели уровней нет', empty: true };
      return {
        levels,
        none: m.default_effort && levels.includes(m.default_effort) ? `как у модели по умолчанию (${profileLevelLabel(m.default_effort)})` : 'как в настройках Codex',
        empty: false,
      };
    }
    if (choice.provider) {
      const pm = providerModelOf(choice, providers)?.model;
      if (pm) {
        const levels = CODEX_EFFORTS.filter((l) => pm.levels.includes(l as ThinkLevel) || (l === 'none' && pm.levels.includes('off')));
        if (!levels.length) return { levels: [], none: 'у этой модели уровней нет', empty: true };
        return { levels, none: 'как у модели по умолчанию', empty: false };
      }
    }
    return { levels: [...CODEX_EFFORTS], none: 'как в настройках Codex', empty: false };
  }
  if (agent === 'antigravity') {
    const m = agyModels ? agyModelOf(choice.model, agyModels, choice.provider) : undefined;
    if (m) {
      const levels = AGY_EFFORTS.filter((l) => m.efforts.includes(l));
      if (!levels.length) return { levels: [], none: 'у этой модели глубины нет', empty: true };
      return {
        levels,
        none: m.default_effort && levels.includes(m.default_effort) ? `как у модели по умолчанию (${profileLevelLabel(m.default_effort)})` : 'как в настройках Antigravity',
        empty: false,
      };
    }
    if (choice.provider) {
      const pm = providerModelOf(choice, providers)?.model;
      if (pm) {
        const levels = AGY_EFFORTS.filter((l) => pm.levels.includes(l as ThinkLevel));
        if (!levels.length) return { levels: [], none: 'у этой модели уровней нет', empty: true };
        return { levels, none: 'как у модели по умолчанию', empty: false };
      }
    }
    return { levels: [...AGY_EFFORTS], none: 'как в настройках Antigravity', empty: false };
  }
  if (choice.provider) {
    const m = providerModelOf(choice, providers)?.model;
    const levels = m?.levels ?? [];
    if (!levels.length) return { levels: [], none: 'у этой модели уровней нет', empty: true };
    return { levels, none: m?.default_level ? `как у модели по умолчанию (${THINK_LEVEL_LABEL[m.default_level]})` : 'как у модели по умолчанию', empty: false };
  }
  const option = models.find((m) => m.value === choice.model);
  if (option && !option.efforts.length) return { levels: [], none: 'у этой модели глубины нет', empty: true };
  return { levels: [...(option?.efforts ?? EFFORT_LEVELS)], none: 'как в настройках', empty: false };
}

/** The level kept when the model changes: one the new model has, else none. */
export const keepLevel = (level: ProfileLevel | null, levels: readonly ProfileLevel[]): ProfileLevel | null => (level && levels.includes(level) ? level : null);

/** The model of a profile as a person names it, and its provider's name (null — agent's own; '' — provider unknown here). */
export function profileModel(
  p: { agent?: AgentKind; model: string; provider?: string | null },
  models: readonly ModelOption[] | undefined,
  providers: readonly Provider[] | undefined,
  codexModels?: readonly CodexModel[],
  agyModels?: readonly AgyModel[],
): { model: string; provider: string | null } {
  const agent = choiceAgent(p);
  if (agent === 'antigravity') {
    if (!p.provider) {
      const m = agyModels ? agyModelOf(p.model, agyModels, null) : undefined;
      return { model: m?.name ?? p.model, provider: null };
    }
    const m = agyModels ? agyModelOf(p.model, agyModels, p.provider) : undefined;
    const own = providerModelOf({ provider: p.provider, model: p.model }, providers);
    const provider = providers?.find((x) => x.id === p.provider);
    return { model: m?.name ?? own?.model.name ?? p.model, provider: provider?.name ?? (providers ? 'провайдер удалён' : '') };
  }
  if (agent === 'codex') {
    if (!p.provider) {
      const m = codexModels ? codexModelOf(p.model, codexModels, null) : undefined;
      return { model: m?.name ?? p.model, provider: null };
    }
    const m = codexModels ? codexModelOf(p.model, codexModels, p.provider) : undefined;
    const own = providerModelOf({ provider: p.provider, model: p.model }, providers);
    const provider = providers?.find((x) => x.id === p.provider);
    return { model: m?.name ?? own?.model.name ?? p.model, provider: provider?.name ?? (providers ? 'провайдер удалён' : '') };
  }
  if (!p.provider) return { model: p.model === 'default' ? 'по умолчанию' : modelLabel(p.model, models ?? []), provider: null };
  const own = providerModelOf({ provider: p.provider, model: p.model }, providers);
  const provider = providers?.find((x) => x.id === p.provider);
  return { model: own?.model.name ?? p.model, provider: provider?.name ?? (providers ? 'провайдер удалён' : '') };
}

/** «DeepSeek V4.1 Flash · OpenRouter · высокая» — what a profile's row says under its name: its model, no count of the instructions (T-300). */
export function profileHintWords(
  p: ModelProfile,
  models: readonly ModelOption[],
  providers: readonly Provider[] | undefined,
  codexModels?: readonly CodexModel[],
  agyModels?: readonly AgyModel[],
): string {
  const agent = profileAgent(p);
  const { model, provider } = profileModel(p, models, providers, codexModels, agyModels);
  const parts = [agent === 'claude' && !p.provider ? modelLabel(p.model, models) : model];
  if (agent !== 'claude') parts.push(AGENT_LABEL[agent]);
  if (provider) parts.push(provider);
  if (p.level) parts.push(profileLevelLabel(p.level));
  const mode = profilePromptMode(p);
  if (mode !== 'background') parts.push(PROFILE_PROMPT_MODE_LABEL[mode].toLowerCase());
  if (profileLayoutSwitch(p)) parts.push('смена раскладки');
  const send = profileSendMode(p);
  if (send !== 'text') parts.push(PROFILE_SEND_MODE_LABEL[send].toLowerCase());
  return parts.join(' · ');
}

// ---------- the money of a session --------------------------------------------------------------------------------

export interface SessionMoney {
  /** «$0.0071», «4,20 ₽» — or «цены не все известны» */
  money: string;
  /** «из кэша 96 %»; null — no input yet */
  cached: string | null;
  /** the money is counted (every token has its price) */
  priced: boolean;
  /** for the hint: tokens and answers */
  tokens: number;
  requests: number;
}

/**
 * The money of a session on a provider's profile (`usageMoney` at the prices of the provider's models, the profile's
 * model for the names the service answers with); null — not a provider's session, the provider not read yet, or no
 * answer yet.
 */
export function sessionMoney(usage: ChatUsage | undefined, profile: Pick<ModelProfile, 'model' | 'provider'> | undefined, providers: readonly Provider[] | undefined): SessionMoney | null {
  if (!usage || !profile?.provider) return null;
  const provider = providers?.find((p) => p.id === profile.provider);
  if (!provider) return null;
  const r = usageMoney(usage, provider.models, profile.model);
  if (!r.tokens) return null;
  const requests = Object.entries(usage).reduce((n, [name, t]) => (/^claude-|^<synthetic>$/.test(name) ? n : n + (t.requests || 0)), 0);
  return {
    money: r.amount === null ? 'цены не все известны' : moneyLabel(r.amount, provider.currency),
    cached: r.cached === null ? null : `из кэша ${Math.round(r.cached * 100)} %`,
    priced: r.amount !== null,
    tokens: r.tokens,
    requests,
  };
}

/** «412 300 токенов, 23 ответа» — the hint of the money. */
export function moneyHint(m: SessionMoney): string {
  const n = m.tokens.toLocaleString('ru-RU');
  const priced = m.priced ? 'Деньги сессии по ценам модели у провайдера' : 'Не у всех токенов известна цена — впиши цены модели в «Провайдеры моделей»';
  return `${priced}: ${n} ${plural(m.tokens, ['токен', 'токена', 'токенов'])}, ${m.requests} ${plural(m.requests, ['ответ', 'ответа', 'ответов'])}.`;
}

/** The toggles of the levels in the model form (T-146) and the line under them. */
export interface FormLevels {
  /** shallow → deep */
  steps: { value: ThinkLevel; label: string; on: boolean; disabled: boolean }[];
  hint: string;
}

/**
 * The levels the model form offers (T-146): only the service's (`found`, `foundLevels`) and the saved ones beyond them,
 * which can only be turned off; the service gave none (`[]`) or they could not be read (null) — the whole scale, the
 * person names them; `'reading'` — only the saved ones while the service's are read. `on` — turned on in the form now.
 */
export function formLevels(found: readonly ThinkLevel[] | null | 'reading', saved: readonly ThinkLevel[], on: readonly ThinkLevel[]): FormLevels {
  const step = (value: ThinkLevel, disabled = false) => ({ value, label: THINK_LEVEL_LABEL[value], on: on.includes(value), disabled });
  if (found === 'reading') return { steps: sortLevels(saved).map((l) => step(l)), hint: 'Читаю уровни сервиса…' };
  if (!found?.length) return { steps: THINK_LEVELS.map((l) => step(l)), hint: 'Сервис уровней не дал → отметь те, что есть у модели.' };
  const alien = (l: ThinkLevel) => !found.includes(l);
  const steps = choosableLevels(found, saved).map((l) => step(l, alien(l) && !on.includes(l)));
  const left = sortLevels(on.filter(alien)).map((l) => `«${THINK_LEVEL_LABEL[l]}»`);
  const hint = left.length
    ? `${left.length > 1 ? `Уровней ${left.join(', ')}` : `Уровня ${left[0]}`} у сервиса нет → ${left.length > 1 ? 'сними их' : 'сними его'}.`
    : 'Только уровни, что дал сервис; снятый не попадёт в выбор уровня.';
  return { steps, hint };
}

// ---------- token pool formatting & UI helpers (T-417) -----------------------------------------------------------

/** «5 ключей», «1 ключ», «Нет ключей» */
export const keysCount = (n: number): string => (n <= 0 ? 'Нет ключей' : `${n} ${plural(n, ['ключ', 'ключа', 'ключей'])}`);

/** Counts total, enabled, and currently usable (active/ready) keys of a provider. */
export function availableKeysCount(
  p: Pick<Provider, 'keys' | 'key_hint' | 'checked_at'>,
  runtime?: ProviderPoolSnapshot | null,
  now = Date.now(),
): { available: number; enabled: number; total: number; blocked: number } {
  const metas = effectiveKeys(p);
  const byId = new Map((runtime?.keys ?? []).map((k) => [k.id, k]));
  let enabled = 0;
  let available = 0;
  let blocked = 0;
  for (const m of metas) {
    if (!m.enabled) continue;
    enabled++;
    const rt = byId.get(m.id);
    if (!rt) {
      available++;
      continue;
    }
    const cdActive = rt.cooldown_until ? Date.parse(rt.cooldown_until) > now : false;
    if (rt.status === 'invalid' || ((rt.status === 'cooldown' || rt.status === 'exhausted') && cdActive)) {
      blocked++;
    } else {
      available++;
    }
  }
  return { available, enabled, total: metas.length, blocked };
}

/** Formats remaining cooldown time compactly: «45 с», «3 мин», «1 ч 20 мин»; '' when expired/missing. */
export function formatCooldownShort(iso: string | null | undefined, now = Date.now()): string {
  if (!iso) return '';
  const diff = Date.parse(iso) - now;
  if (!Number.isFinite(diff) || diff <= 0) return '';
  const sec = Math.ceil(diff / 1000);
  if (sec < 60) return `${sec} с`;
  const min = Math.ceil(sec / 60);
  if (min < 60) return `${min} мин`;
  const h = Math.floor(min / 60);
  const rem = min % 60;
  return rem ? `${h} ч ${rem} мин` : `${h} ч`;
}

/** Compact live quota string for OpenCode Go windows or remaining USD balance. */
export function keyUsageNote(rt?: ProviderKeyRuntime): string | null {
  if (!rt) return null;
  if (rt.usage?.length) {
    const shortWin = (w: ProviderUsageWindow): string => {
      const name = w.kind === 'five_hour' ? '5 ч' : w.kind === 'weekly' ? 'нед' : w.kind === 'monthly' ? 'мес' : w.kind;
      return `${name} ${Math.round(w.used)}%`;
    };
    return rt.usage.slice(0, 2).map(shortWin).join(' · ');
  }
  if (typeof rt.remaining_usd === 'number' && Number.isFinite(rt.remaining_usd)) {
    return `остаток $${rt.remaining_usd.toFixed(2)}`;
  }
  return null;
}

export interface KeyStatusDisplay {
  label: string;
  tone: 'ok' | 'warn' | 'err' | 'plain';
  title: string;
  usageNote: string | null;
}

/** Computes the status chip label, tone, tooltip, and optional quota summary for one key row. */
export function keyStatusInfo(
  meta: ProviderKeyMeta,
  rt: ProviderKeyRuntime | undefined,
  opts: { isSessionMode?: boolean; now?: number } = {},
): KeyStatusDisplay {
  const now = opts.now ?? Date.now();
  const usageNote = keyUsageNote(rt);
  if (!meta.enabled) {
    return { label: PROVIDER_KEY_STATUS_LABEL.disabled, tone: 'plain', title: 'Выключен пользователем', usageNote };
  }
  const st = rt?.status ?? 'ready';
  const wait = formatCooldownShort(rt?.cooldown_until, now);
  if (st === 'invalid') {
    return {
      label: PROVIDER_KEY_STATUS_LABEL.invalid,
      tone: 'err',
      title: rt?.last_error ? `Ошибка: ${rt.last_error}` : 'Ключ не принят сервисом',
      usageNote,
    };
  }
  if (st === 'exhausted' && (!rt?.cooldown_until || wait)) {
    return {
      label: wait ? `Исчерпан` : PROVIDER_KEY_STATUS_LABEL.exhausted,
      tone: 'err',
      title: [rt?.last_error || 'Исчерпан баланс или окно подписки', wait ? `до сброса ${wait}` : ''].filter(Boolean).join(' · '),
      usageNote,
    };
  }
  if (st === 'cooldown' && wait) {
    return {
      label: `Пауза ${wait}`,
      tone: 'warn',
      title: [rt?.last_error || 'Временная пауза по лимиту', `повтор через ${wait}`].filter(Boolean).join(' · '),
      usageNote,
    };
  }
  if (opts.isSessionMode && rt?.sessions && rt.sessions > 0) {
    const label = `${rt.sessions} ${plural(rt.sessions, ['сессия', 'сессии', 'сессий'])}`;
    return { label, tone: 'ok', title: `Закреплено: ${label}`, usageNote };
  }
  if (st === 'active') {
    return { label: PROVIDER_KEY_STATUS_LABEL.active, tone: 'ok', title: 'Текущий активный ключ', usageNote };
  }
  return { label: PROVIDER_KEY_STATUS_LABEL.ready, tone: 'plain', title: 'В резерве, готов к работе', usageNote };
}

/** Splits a masked hint (`sk-or-v1-…a1b2`) into prefix and tail so narrow phones can hide the prefix cleanly. */
export function splitHint(hint: string): { prefix: string; tail: string } {
  const idx = hint.indexOf('…');
  if (idx <= 0) return { prefix: '', tail: hint };
  return { prefix: hint.slice(0, idx), tail: hint.slice(idx) };
}

/** Counts non-empty lines in the bulk key input textarea before submission. */
export function countBulkKeyLines(text: string): number {
  return text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean).length;
}

/** Computes header status dot and short warning text for a collapsed provider row. */
export function providerRowStatus(
  p: Provider,
  runtime?: ProviderPoolSnapshot | null,
  going = false,
  now = Date.now(),
): { dot: 'ok' | 'down' | 'empty'; problem: string | null } {
  const counts = availableKeysCount(p, runtime, now);
  if (going) return { dot: counts.available > 0 ? 'ok' : 'empty', problem: 'Нейросеть настраивает…' };
  if (p.pending) return { dot: counts.available > 0 ? 'ok' : 'empty', problem: 'Настроила нейросеть → открой и сохрани' };
  if (!p.format) return { dot: 'down', problem: 'Формат не определён' };
  if (!sessionReady(p)) return { dot: 'down', problem: 'Сессии не поддерживаются' };
  if (counts.total === 0) return { dot: 'empty', problem: 'Нет ключей' };
  if (counts.available === 0) return { dot: 'down', problem: 'Нет доступных ключей' };
  if (p.error) return { dot: 'down', problem: sentence(p.error) };
  return { dot: 'ok', problem: null };
}
