/**
 * Model providers of the board (T-134, SPEC §«HTTP/WS API» «Провайдеры моделей»): «Подключить» by the address and the
 * key, then the three levels of D-2026-10-31-T133 — the known service (known.ts, services.ts), the requests of the check
 * and the service's model list with models.dev (probe.ts, catalog.ts), the documentation parsed by Claude (docs.ts) —
 * fill one form: the format, the models with their window, output, prices and thinking levels. Any field set by hand
 * stays (`edited`). Sessions on a profile with a provider get their variables from `launchFor` (launch.ts).
 * «Пояснить нейронке» (T-143) skips the levels: the person's words go to the network at once (`startAi`), what it finds
 * is set on the provider and checked by QED's own requests, the provider keeps `pending` until «Сохранить».
 *
 * Writes: every change re-reads `~/.qed/settings.json` and writes it in the same tick (store.ts), so two requests never
 * lose each other's change, and the profiles' writes (profiles.ts, synchronous too) neither. The network and the
 * Credential Manager come before the write.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes, randomUUID } from 'node:crypto';
import {
  AI_SETUP_TEXT_MAX,
  BRIDGE_UNFIT_SERVICES,
  effectiveKeys,
  effectivePool,
  isAgyEffort,
  isPoolMode,
  isPriceCurrency,
  isProviderFormat,
  isThinkLevel,
  keyStoreSlot,
  MODEL_FIELDS,
  profileAgent,
  profileCodexEffort,
  profileThinkLevel,
  PROVIDER_EXTRA_MAX,
  PROVIDER_KEY_LABEL_MAX,
  PROVIDER_KEYS_MAX,
  PROVIDER_MODELS_MAX,
  PROVIDER_NAME_MAX,
  PROVIDER_ROUTE_MAX,
  PROVIDERS_MAX,
  ROUTE_TAG_RE,
  syncKeyHint,
  choosableLevels,
  foundLevels,
  hasEndpoints,
  hasUsage,
  providerModelProfiles,
  type AgentKind,
  type AiSetup,
  type AiSetupsResponse,
  type CatalogModel,
  type DocsJob,
  type FieldSource,
  type ModelField,
  type ModelPrice,
  type ModelProfile,
  type Provider,
  type ProviderCatalogResponse,
  type ProviderEndpoint,
  type ProviderEndpointsResponse,
  type ProviderFormat,
  type ProviderKeyCheckResult,
  type ProviderKeyMeta,
  type ProviderKeysAddResponse,
  type ProviderKeysCheckResponse,
  type ProviderKeysResetResponse,
  type ProviderModel,
  type ProviderPending,
  type ProviderPoolConfig,
  type ProviderPoolSnapshot,
  type ProviderReport,
  type ProviderRoute,
  type ProviderUsageResponse,
  type PriceCurrency,
  type ProvidersResponse,
  type ThinkLevel,
} from '../../shared/api.js';
import { AGENT_WHO, PROVIDER_BRIDGE_UNFIT, PROVIDER_FORMAT_LABEL, PROVIDER_VIA_BRIDGE, THINK_LEVEL_LABEL, profileLevelLabel } from '../../shared/labels.js';
import { selfCommandLine } from '../../shared/self.js';
import { qedHome, readProfiles, readSettings } from '../../shared/settings.js';
import { writeFileAtomic } from '../../shared/store.js';
import { proxyLabel } from '../../shared/labels.js';
import { networkFile, networkFromRaw } from '../voice/network.js';
import { proxyLine, proxyView } from '../voice/proxy.js';
import { completeModel, fillFrom, modelsDevIndex, readCatalog, readEndpoints, type ListedModel, type ModelsDevIndex } from './catalog.js';
import { AI_TIMEOUT_MS, aiPrompt, runDocs, docsPrompt, type DocsModel, type DocsResult, type DocsRunning, type DocsRunOptions } from './docs.js';
import { defaultKeyStore, deleteKeysByPrefix, deleteKeysMany, getKeysMany, keyHint, setKeysMany, type KeyStore } from './keys.js';
import { effectiveSticky, launchForProfile, withRoute, withSession, type ProviderLaunch } from './launch.js';
import { configuredProxy, netRequest, proxyUrl, savedAgentNetwork, savedNetwork, savedProxy } from './net.js';
import { TokenPoolManager } from './pool.js';
import { anthropicHeaders, checkModel, detectFormat, keyLine, openaiHeaders, parseOpenCodeGoUsage, refusalWords, stopWords } from './probe.js';
import { saveLearned, serviceById, serviceOfUrl } from './services.js';
import { hostOf, orderLevels, priceFromRaw, PROVIDER_KEY_ID_RE, PROVIDER_MODEL_RE, readProviders, writeProviders } from './store.js';
import type { GetJson, ServiceInfo } from './types.js';
import { NO_PRICE } from './types.js';
import { freshNotes } from './known.js';

/** A refusal of a provider's route: the HTTP status and the words for the person («что не так → что сделать»). */
export class ProviderRefusal extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = 'ProviderRefusal';
  }
}

export const CATALOG_TTL_MS = 30 * 60_000;
export const MODELS_DEV_URL = 'https://models.dev/api.json';
export const MODELS_DEV_TTL_MS = 24 * 3600_000;
/**
 * Wait briefly for the first catalog. Later reads use the file during a background refresh.
 */
export const MODELS_DEV_WAIT_MS = 2_500;
/** After a failed read of models.dev the next try waits this long: a slow line is not asked on every press. */
export const MODELS_DEV_RETRY_MS = 10 * 60_000;
/** A model's suppliers are read again after this long (the window «Поставщики» has «Обновить» besides). */
export const ENDPOINTS_TTL_MS = 10 * 60_000;
/** Subscription usage limits of a provider (`GET /api/providers/:id/usage`, T-371) are cached for this long. */
export const USAGE_TTL_MS = 60_000;
const KEY_RE = /^[\x21-\x7e]{8,500}$/;
/** The fields of a model the chosen suppliers decide (T-141). */
const ROUTE_FIELDS = ['context', 'output', 'price'] as const satisfies readonly ModelField[];
/** «Пояснить нейронке» (T-143): runs at once, runs kept for the board (the finished ones go first), new models of one answer. */
export const AI_RUNNING_MAX = 3;
export const AI_SETUPS_KEPT = 20;
export const AI_NEW_MODELS_MAX = 10;
/** The words of a run stopped by the person (docs.ts `runDocs`). */
const STOPPED = 'разбор остановлен';

export interface ProvidersOptions {
  settingsFile: string;
  log: (line: string) => void;
  keys?: KeyStore;
  env?: NodeJS.ProcessEnv;
  /** models.dev's index; tests give null (no network) */
  modelsDev?: () => Promise<ModelsDevIndex | null>;
  /** tests: models.dev on a local fake and the wait of the first read */
  modelsDevUrl?: string;
  modelsDevWaitMs?: number;
  /** the run of «Разобрать документацию»; tests give a fake */
  docs?: (o: DocsRunOptions) => DocsRunning;
  /** the command Claude Code runs for a provider's key */
  keyCommand?: (id: string) => string;
  now?: () => Date;
  /** tests: the pause between the cache requests of a check */
  cacheWaitMs?: number;
  /**
   * «Пояснить нейронке» ended (T-143): the boards' toast and the phone's notice (app.ts); `tag` — a newer notice of the
   * same run replaces the older one on the phone
   */
  notify?: (level: 'info' | 'warn', text: string, tag: string) => void;
  /** T-303: called whenever a provider key is written or deleted (invalidates in-memory key caches such as `AgyBridge`). */
  onKeyChange?: (id: string) => void;
  /** T-417: optional shared token pool manager (created internally over `keys` when omitted). */
  pool?: TokenPoolManager;
}

const obj = (v: unknown): Record<string, unknown> | null => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null);

/**
 * The line of a report about how sessions reach a service of `format` (T-139): through the translator for the OpenAI
 * formats, not at all for a service it cannot take; null — Anthropic's format, nothing to say.
 */
function formatLine(format: ProviderFormat, service: string | null): string | null {
  if (format === 'anthropic') return null;
  if (service && BRIDGE_UNFIT_SERVICES.includes(service)) return `сессии на нём пока не запускаются: ${PROVIDER_BRIDGE_UNFIT}`;
  return PROVIDER_VIA_BRIDGE;
}

/** The address as the person typed it → a URL with a scheme, or why not. */
export function normalizeUrl(raw: unknown): string | { error: string } {
  if (typeof raw !== 'string' || !raw.trim()) return { error: 'нужен адрес сервиса → вставь адрес API из его документации' };
  let s = raw.trim().replace(/^['"`<]+|['"`>]+$/g, '');
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) s = `https://${s}`;
  let u: URL;
  try {
    u = new URL(s);
  } catch {
    return { error: `адрес «${raw.trim().slice(0, 80)}» не читается → нужен вид https://сайт/путь` };
  }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return { error: 'адрес должен начинаться с https://' };
  u.hash = '';
  u.search = '';
  return u.toString().replace(/\/+$/, '');
}

/** Levels a session takes by default when the list gave none: `high` if the model has it, else its deepest. */
function defaultLevelOf(levels: readonly ThinkLevel[]): ThinkLevel | null {
  if (levels.includes('high')) return 'high';
  const on = levels.filter((l) => l !== 'off');
  return on.at(-1) ?? null;
}

/** The fields a list's model knows, as `list` — when its reader did not say where each came from. */
function listedSources(m: ListedModel): Partial<Record<ModelField, FieldSource>> {
  if (m.sources) return { ...m.sources };
  const out: Partial<Record<ModelField, FieldSource>> = {};
  if (m.name && m.name !== m.id) out.name = 'list';
  if (m.context != null) out.context = 'list';
  if (m.output != null) out.output = 'list';
  if (m.price.input != null || m.price.output != null) out.price = 'list';
  if (m.levels.length) out.levels = 'list';
  if (m.default_level) out.default_level = 'list';
  return out;
}

/**
 * A model's fields from the levels, with the source of each: the service's list (its reader marks what came from the
 * known service) → the known service's own models → models.dev (its dollar prices only for a provider in dollars) → the
 * known service's levels. The default level: the list's, else `high`, else the deepest.
 */
export function autoModel(id: string, listed: ListedModel | null, service: ServiceInfo | null, dev: ModelsDevIndex | null, currency: PriceCurrency): ProviderModel {
  const own = service?.models?.find((m) => m.id === id) ?? null;
  let m: ListedModel = listed ? { ...listed, price: { ...listed.price }, levels: [...listed.levels], sources: listedSources(listed) } : { id, name: id, context: null, output: null, price: { ...NO_PRICE }, levels: [], sources: {} };
  if (own) m = fillFrom(m, own, 'service');
  m = completeModel(m, dev, service, currency);
  const levels = orderLevels(m.levels);
  const sources: Partial<Record<ModelField, FieldSource>> = { ...(m.sources ?? {}) };
  let default_level = m.default_level && levels.includes(m.default_level) ? m.default_level : null;
  if (!default_level) {
    default_level = defaultLevelOf(levels);
    if (default_level) sources.default_level = sources.levels;
    else delete sources.default_level;
  }
  return { id, name: m.name || id, context: m.context, output: m.output, price: m.price, levels, default_level, sources, edited: [] };
}

/** What the levels did not get, in words: of the added models — any of them lacks it; of the list — none has it. */
export function missingOf(added: readonly ProviderModel[], listed: readonly CatalogModel[] | null): string[] {
  if (!added.length && !listed?.length) return ['список моделей'];
  const out: string[] = [];
  const pool: ReadonlyArray<Pick<CatalogModel, 'price' | 'levels' | 'context'>> = added.length ? added : (listed ?? []);
  const lack = (has: (m: Pick<CatalogModel, 'price' | 'levels' | 'context'>) => boolean) => (added.length ? pool.some((m) => !has(m)) : !pool.some(has));
  if (lack((m) => m.price.input != null && m.price.output != null)) out.push('цены');
  if (lack((m) => m.levels.length > 0)) out.push('уровни размышлений');
  if (lack((m) => m.context != null)) out.push('окно');
  return out;
}

function newId(): string {
  return randomBytes(4).toString('hex');
}

interface Job extends DocsJob {
  run: DocsRunning | null;
}

interface AiJob extends AiSetup {
  run: DocsRunning | null;
  /** the key given with the words: in memory only, until it is in the Credential Manager */
  key: string | null;
  /** a new provider goes through the proxy */
  proxy: boolean;
}

/** The body of «Свои параметры запроса» as the person or the network gives it → kept, or the refusal. */
function bodyOf(v: unknown): Record<string, unknown> {
  const o = obj(v);
  if (!o) throw new ProviderRefusal(400, 'свои параметры запроса: тело — JSON-объект, например {"provider":{"order":["wafer"]}}');
  if (JSON.stringify(o).length > PROVIDER_EXTRA_MAX) throw new ProviderRefusal(400, `свои параметры запроса длиннее ${PROVIDER_EXTRA_MAX} знаков → сократи их`);
  if ('model' in o || 'messages' in o) throw new ProviderRefusal(400, 'в своих параметрах нельзя model и messages — их задаёт сессия');
  return o;
}

/** The headers of «Свои параметры запроса» → kept, or the refusal (never the key). */
function headersOf(v: unknown): Record<string, string> {
  const o = obj(v);
  if (!o) throw new ProviderRefusal(400, 'свои заголовки — JSON-объект «имя: значение»');
  const h: Record<string, string> = {};
  for (const [name, val] of Object.entries(o)) {
    if (!/^[A-Za-z0-9-]{1,100}$/.test(name)) throw new ProviderRefusal(400, `заголовок «${name.slice(0, 40)}» — только латиница, цифры и дефис`);
    if (typeof val !== 'string' || /[\r\n]/.test(val) || !/^[\x20-\x7e]*$/.test(val)) throw new ProviderRefusal(400, `значение заголовка ${name} — строка латиницей без переносов`);
    if (/^(authorization|x-api-key)$/i.test(name)) throw new ProviderRefusal(400, `заголовок ${name} задаёт ключ — впиши ключ в поле ключа, не сюда`);
    h[name] = val;
  }
  if (JSON.stringify(h).length > PROVIDER_EXTRA_MAX) throw new ProviderRefusal(400, `свои заголовки длиннее ${PROVIDER_EXTRA_MAX} знаков → сократи их`);
  return h;
}

export class ProvidersService {
  private readonly o: ProvidersOptions;
  private readonly keys: KeyStore;
  readonly pool: TokenPoolManager;
  private readonly env: NodeJS.ProcessEnv;
  private readonly catalogs = new Map<string, { at: number; resp: ProviderCatalogResponse; models: ListedModel[] }>();
  private readonly jobs = new Map<string, Job>();
  /** «Пояснить нейронке» (T-143) since the server started, in the order they began */
  private readonly aiJobs = new Map<string, AiJob>();
  /** the documentation's draft of a provider, kept until a check of a model confirms it (then a known service) */
  private readonly drafts = new Map<string, DocsResult>();
  /** models.dev's index: `at` — when that copy was read from models.dev (the file's time for a copy from the disk) */
  private devIndex: { at: number; idx: ModelsDevIndex | null } | null = null;
  private devInflight: Promise<ModelsDevIndex | null> | null = null;
  private devFileRead = false;
  private devRetryAt = 0;
  /** the suppliers of `<provider>\n<model>` as last read */
  private readonly endpointLists = new Map<string, { at: number; resp: ProviderEndpointsResponse }>();
  /** subscription usage limits of `<provider>` or `<provider>:<keyId>` (`GET /api/providers/:id/usage`, T-371, T-417) */
  private readonly usageLists = new Map<string, { at: number; resp: ProviderUsageResponse }>();
  /** monotonic revision per provider: incremented on key/proxy/service/base_url change or removal so stale inflight usage writes are discarded (M6, T-371) */
  private readonly usageRev = new Map<string, number>();
  /** inflight usage fetches per cache key: coalesces concurrent calls on empty/stale cache */
  private readonly usageInflight = new Map<string, { rev: number; run: Promise<ProviderUsageResponse> }>();
  /** one check of a provider at a time: a second press waits for the first */
  private readonly checking = new Map<string, Promise<ProviderReport>>();

  private invalidateUsage(id: string): void {
    this.usageRev.set(id, (this.usageRev.get(id) ?? 0) + 1);
    for (const k of [...this.usageLists.keys()]) if (k === id || k.startsWith(`${id}:`)) this.usageLists.delete(k);
    for (const k of [...this.usageInflight.keys()]) if (k === id || k.startsWith(`${id}:`)) this.usageInflight.delete(k);
  }

  private notifyKeyChange(slotOrPid: string): void {
    const pid = slotOrPid.includes(':') ? slotOrPid.slice(0, slotOrPid.indexOf(':')) : slotOrPid;
    this.pool.invalidate(pid);
    this.o.onKeyChange?.(pid);
  }

  constructor(o: ProvidersOptions) {
    this.o = o;
    const base = o.keys ?? defaultKeyStore(o.env);
    this.env = o.env ?? process.env;
    this.pool =
      o.pool ??
      new TokenPoolManager({
        keys: base,
        log: o.log,
        now: () => this.now().getTime(),
        notify: o.notify ? (level, text, tag) => o.notify?.(level, text, tag) : undefined,
        onExhausted: (provider, keyId, secret) => {
          if (hasUsage(provider)) void this.refreshExhaustedKeyUsage(provider, keyId, secret);
        },
      });
    this.keys = {
      get: (id) => base.get(id),
      set: async (id, key) => {
        await base.set(id, key);
        this.notifyKeyChange(id);
      },
      delete: async (id) => {
        await base.delete(id);
        this.notifyKeyChange(id);
      },
      getMany: (ids) => getKeysMany(base, ids),
      setMany: async (entries) => {
        const pairs = entries instanceof Map ? [...entries.entries()] : [...entries];
        await setKeysMany(base, pairs);
        const pids = new Set(pairs.map(([slot]) => (slot.includes(':') ? slot.slice(0, slot.indexOf(':')) : slot)));
        for (const pid of pids) this.notifyKeyChange(pid);
      },
      deleteMany: async (ids) => {
        await deleteKeysMany(base, ids);
        const pids = new Set(ids.map((slot) => (slot.includes(':') ? slot.slice(0, slot.indexOf(':')) : slot)));
        for (const pid of pids) this.notifyKeyChange(pid);
      },
      deleteByPrefix: async (prefix) => {
        await deleteKeysByPrefix(base, prefix);
        this.notifyKeyChange(prefix);
      },
    };
  }

  /** Background OpenCode Go usage lookup after a key hits 402/quota so cooldown aligns with exact `resets_at`. */
  private async refreshExhaustedKeyUsage(provider: Provider, keyId: string, secret: string): Promise<void> {
    const service = this.service(provider);
    if (!service?.usage_url) return;
    try {
      const a = await netRequest({ url: service.usage_url, headers: openaiHeaders(secret), proxy: this.proxyFor(provider), timeoutMs: 15_000 });
      if (a.status !== 200) return;
      const windows = parseOpenCodeGoUsage(a.json);
      if (windows) this.pool.applyUsage(provider.id, keyId, windows);
    } catch {
      // best-effort background refinement
    }
  }

  private now(): Date {
    return this.o.now?.() ?? new Date();
  }

  list(): ProvidersResponse {
    let proxy;
    try {
      proxy = configuredProxy(this.o.settingsFile);
    } catch {
      // A broken route must not hide the list or prevent fixing the settings.
      proxy = null;
    }
    const providers = this.read();
    const runtime: Record<string, ProviderPoolSnapshot> = {};
    for (const p of providers) runtime[p.id] = this.pool.snapshot(p);
    return { providers, proxy: proxy ? proxyLabel(proxyView(proxy)) : null, runtime };
  }

  private get(id: string): Provider {
    const p = this.read().find((x) => x.id === id);
    if (!p) throw new ProviderRefusal(404, 'провайдера нет — его удалили, обнови окно настроек');
    return p;
  }

  /** Re-reads the file, changes provider `id` by `fn` and writes — in one tick. */
  private mutate(id: string, fn: (p: Provider) => Provider | void): Provider {
    const list = this.read();
    const at = list.findIndex((x) => x.id === id);
    if (at < 0) throw new ProviderRefusal(404, 'провайдера нет — его удалили, обнови окно настроек');
    const next = fn(structuredClone(list[at])) ?? list[at];
    list[at] = next;
    try {
      writeProviders(this.o.settingsFile, list);
    } catch (e) {
      throw new ProviderRefusal(500, `настройки не сохранены: ${(e as Error).message}`);
    }
    return next;
  }

  /**
   * The providers of the settings with the notes of their known service up to date (T-141, `freshNotes`): what the board
   * shows and what the next change writes.
   */
  private read(): Provider[] {
    return readProviders(this.o.settingsFile).map((p) => {
      const notes = freshNotes(p.notes, this.service(p));
      return notes.length === p.notes.length && notes.every((n, i) => n === p.notes[i]) ? p : { ...p, notes };
    });
  }

  private service(p: Provider): ServiceInfo | null {
    return serviceById(p.service, this.env);
  }

  private networkFor(p: Pick<Provider, 'proxy' | 'name'>) {
    let network;
    try {
      network = savedNetwork(this.o.settingsFile, p.proxy);
    } catch (e) {
      throw new ProviderRefusal(400, (e as Error).message);
    }
    if (!network.proxy && p.proxy) throw new ProviderRefusal(400, `${p.name}: включено «через прокси», но прокси не задан → впиши его в настройках, «Сервер и сеть», или выключи прокси у провайдера`);
    return network;
  }

  private proxyFor(p: Pick<Provider, 'proxy' | 'name'>) {
    return this.networkFor(p).proxy;
  }

  private async keyOf(p: Provider, keyId?: string): Promise<string> {
    const metas = effectiveKeys(p);
    let key: string | null = null;
    try {
      if (keyId) {
        const meta = metas.find((k) => k.id === keyId);
        if (!meta) throw new ProviderRefusal(404, `${p.name}: ключа «${keyId}» нет в пуле`);
        key = await this.keys.get(keyStoreSlot(p.id, meta));
      } else if (metas.length) {
        const secrets = await this.pool.loadSecrets(p);
        const snap = this.pool.snapshot(p);
        const preferred = snap.active_key ?? metas.find((k) => k.enabled && secrets.has(k.id))?.id ?? metas.find((k) => secrets.has(k.id))?.id;
        key = (preferred ? secrets.get(preferred) : null) ?? null;
      } else {
        key = await this.keys.get(p.id);
      }
    } catch (e) {
      if (e instanceof ProviderRefusal) throw e;
      throw new ProviderRefusal(500, `ключ не прочитан: ${(e as Error).message}`);
    }
    if (!key) throw new ProviderRefusal(409, `${p.name}: ключа нет в диспетчере учётных данных Windows → впиши ключ заново`);
    return key;
  }

  private getJson(proxy: ReturnType<typeof savedProxy>): GetJson {
    return async (url, headers) => {
      const a = await netRequest({ url, headers, proxy, timeoutMs: 30_000 });
      return { status: a.status, json: a.json };
    };
  }

  // ---------- models.dev ----------

  /**
   * models.dev's index for the fields a list lacks — never a long wait (T-141): a copy read within a day answers at once;
   * an older copy answers at once too, and a new one comes in the background; with no copy at all the first request waits
   * up to `waitMs`, then goes on without it (the copy fills the next requests).
   */
  private async dev(waitMs = this.o.modelsDevWaitMs ?? MODELS_DEV_WAIT_MS): Promise<ModelsDevIndex | null> {
    if (this.o.modelsDev) return this.o.modelsDev();
    if (!this.devFileRead) {
      this.devFileRead = true;
      this.readDevFile();
    }
    if (this.devIndex && Date.now() - this.devIndex.at < MODELS_DEV_TTL_MS) return this.devIndex.idx;
    if (Date.now() < this.devRetryAt) return this.devIndex?.idx ?? null;
    const load = this.devInflight ?? (this.devInflight = this.fetchDev().finally(() => (this.devInflight = null)));
    if (this.devIndex) return this.devIndex.idx;
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<null>((r) => {
      timer = setTimeout(() => r(null), waitMs);
      timer.unref?.();
    });
    try {
      return await Promise.race([load, late]);
    } finally {
      clearTimeout(timer);
    }
  }

  /** `~/.qed/models-dev.json` as the index, its time as the time of the copy; none or broken — nothing. */
  private readDevFile(): void {
    const file = path.join(qedHome(this.env), 'models-dev.json');
    try {
      const st = fs.statSync(file);
      this.devIndex = { at: st.mtimeMs, idx: modelsDevIndex(JSON.parse(fs.readFileSync(file, 'utf8')) as unknown) };
    } catch {
      // no copy yet
    }
  }

  /** A failed refresh leaves the previous catalog intact. Use the same route as model requests. */
  private async fetchDev(): Promise<ModelsDevIndex | null> {
    const file = path.join(qedHome(this.env), 'models-dev.json');
    try {
      const proxy = savedProxy(this.o.settingsFile);
      const a = await netRequest({ url: this.o.modelsDevUrl ?? MODELS_DEV_URL, proxy, timeoutMs: 30_000 });
      if (a.status !== 200 || !obj(a.json)) throw new Error(`models.dev ответил ${a.status}`);
      const json = a.json;
      try {
        writeFileAtomic(file, JSON.stringify(json));
      } catch {
        // the index works from memory all the same
      }
      const idx = modelsDevIndex(json);
      this.devIndex = { at: Date.now(), idx };
      return idx;
    } catch {
      this.devRetryAt = Date.now() + MODELS_DEV_RETRY_MS;
      return this.devIndex?.idx ?? null;
    }
  }

  // ---------- the list of the service ----------

  private async readList(p: Provider, key: string, force = false): Promise<{ models: ListedModel[]; source: string }> {
    const kept = this.catalogs.get(p.id);
    if (!force && kept && Date.now() - kept.at < CATALOG_TTL_MS) return { models: kept.models, source: kept.resp.source };
    const service = this.service(p);
    const r = await readCatalog(service, p.base_url, key, this.getJson(this.proxyFor(p)));
    const draft = this.drafts.get(p.id);
    const models: ListedModel[] = [...r.models];
    for (const d of draft?.models ?? [])
      if (!models.some((m) => m.id === d.id)) models.push({ id: d.id, name: d.name, context: d.context, output: d.output, price: d.price ?? { ...NO_PRICE }, levels: d.levels, default_level: d.default_level, sources: {} });
    const resp: ProviderCatalogResponse = { models, fetched_at: this.now().toISOString(), source: r.source };
    this.catalogs.set(p.id, { at: Date.now(), resp, models });
    return { models, source: r.source };
  }

  async catalog(id: string, refresh = false): Promise<ProviderCatalogResponse> {
    const p = this.get(id);
    const key = await this.keyOf(p);
    const [r, dev] = await Promise.all([this.readList(p, key, refresh).catch((e: Error) => e), this.dev().catch(() => null)]);
    if (r instanceof Error) throw new ProviderRefusal(502, `${p.name}: ${r.message}`);
    const kept = this.catalogs.get(id)!;
    const service = this.service(p);
    // the fields the list lacks, from models.dev — what «Добавить модель» shows before the choice
    const models = kept.models.map((m) => completeModel(m, dev, service, p.currency));
    return { ...kept.resp, models, source: dev ? `${kept.resp.source} и models.dev` : kept.resp.source };
  }

  // ---------- connect ----------

  async connect(body: unknown): Promise<ProviderReport> {
    const b = obj(body) ?? {};
    const url = normalizeUrl(b.base_url);
    if (typeof url !== 'string') throw new ProviderRefusal(400, url.error);
    const key = typeof b.key === 'string' ? b.key.trim() : '';
    if (!KEY_RE.test(key)) throw new ProviderRefusal(400, 'ключ — строка без пробелов, как её дал сервис → скопируй его целиком');
    if (readProviders(this.o.settingsFile).length >= PROVIDERS_MAX) throw new ProviderRefusal(409, `провайдеров уже ${PROVIDERS_MAX} → удали ненужный`);
    const service = serviceOfUrl(url, this.env);
    if (service?.format === 'none') throw new ProviderRefusal(400, `${service.name} не годится для сессий: ${service.notes[0] ?? 'нет вызова инструментов'}`);
    const wantProxy = b.proxy === true;
    const proxy = this.proxyFor({ proxy: wantProxy, name: service?.name ?? hostOf(url) });
    const id = this.freeId();
    // the Credential Manager (a PowerShell child, up to a second) works while the service is asked
    const saving = this.keys.set(id, key).then(
      () => null,
      (e: Error) => new ProviderRefusal(500, `ключ не сохранён в диспетчере учётных данных Windows: ${e.message}`),
    );
    const found = await detectFormat(url, service, { key, proxy, cacheWaitMs: this.o.cacheWaitMs });
    const unsaved = await saving;
    if ('error' in found || unsaved) {
      if (!unsaved) await this.keys.delete(id).catch(() => undefined);
      throw unsaved ?? new ProviderRefusal(400, (found as { error: string }).error);
    }
    const lines: string[] = [service ? `узнал сервис: ${service.name}` : 'сервис незнакомый — всё взято из его ответов', ...found.lines];
    const draft: Provider = {
      id,
      name: (service?.name ?? hostOf(found.base)).slice(0, PROVIDER_NAME_MAX),
      base_url: found.base,
      service: service?.id ?? null,
      format: found.format,
      key_hint: keyHint(key),
      currency: service?.currency ?? 'USD',
      proxy: wantProxy,
      sticky: !!service?.sticky,
      strict: !!service?.strict,
      body: {},
      headers: {},
      models: [],
      missing: [],
      notes: [...(service?.notes ?? [])],
      checked_at: this.now().toISOString(),
    };
    let listed: ListedModel[] | null = null;
    if (found.quick) {
      // a known service, the key checked by one request (T-141): its list — ~0.8 MB at OpenRouter — and models.dev come in
      // the background, «Выбрать из списка» finds them read; the known service's list has every field
      lines.push('модели — кнопкой «Выбрать из списка» ниже');
    } else {
      const [r, dev] = await Promise.all([this.readList(draft, key, true).catch((e: Error) => e), this.dev().catch(() => null)]);
      if (r instanceof Error) {
        lines.push(`список моделей не получен: ${r.message}`);
        if (found.ids.length) {
          listed = found.ids.map((mid): ListedModel => ({ id: mid, name: mid, context: null, output: null, price: { ...NO_PRICE }, levels: [] }));
          this.catalogs.set(id, { at: Date.now(), resp: { models: listed, fetched_at: this.now().toISOString(), source: 'список сервиса' }, models: listed });
          lines.push(`имена моделей — из ответа сервиса: ${listed.length}`);
        }
      } else {
        listed = r.models;
        lines.push(`моделей в списке: ${r.models.length} (${r.source})`);
      }
      if (listed) listed = listed.map((m) => completeModel(m, dev, service, draft.currency));
    }
    draft.missing = found.quick ? [] : missingOf([], listed);
    const bridgeLine = formatLine(found.format, service?.id ?? null);
    if (bridgeLine) lines.push(bridgeLine);
    if (draft.missing.length) lines.push(`Не получилось достать: ${draft.missing.join(', ')}`);
    // another «Подключить» may have filled the list meanwhile: the key kept for this one goes then
    const list = readProviders(this.o.settingsFile);
    let refusal: ProviderRefusal | null = list.length >= PROVIDERS_MAX ? new ProviderRefusal(409, `провайдеров уже ${PROVIDERS_MAX} → удали ненужный`) : null;
    if (!refusal)
      try {
        writeProviders(this.o.settingsFile, [...list, draft]);
      } catch (e) {
        refusal = new ProviderRefusal(500, `настройки не сохранены: ${(e as Error).message}`);
      }
    if (refusal) {
      this.catalogs.delete(id);
      await this.keys.delete(id).catch(() => undefined);
      throw refusal;
    }
    this.o.log(`провайдер «${draft.name}» подключён: ${PROVIDER_FORMAT_LABEL[found.format]}, ${found.base}`);
    if (found.quick) {
      void this.readList(draft, key, true).catch((e: Error) => this.o.log(`провайдер «${draft.name}»: ${e.message}`));
      void this.dev().catch(() => null);
    }
    return { provider: draft, lines };
  }

  private freeId(): string {
    const taken = new Set(readProviders(this.o.settingsFile).map((p) => p.id));
    let id = newId();
    while (taken.has(id)) id = newId();
    return id;
  }

  // ---------- change, remove ----------

  async patch(id: string, body: unknown): Promise<Provider> {
    const b = obj(body);
    if (!b) throw new ProviderRefusal(400, 'тело должно быть JSON-объектом');
    const p = this.get(id);
    const set: Partial<Provider> = {};
    const log: string[] = [];
    let newKey: string | null = null;
    // Validate every field before mutating the Credential Manager or settings (m7, T-371)
    for (const [k, v] of Object.entries(b)) {
      if (k === 'name') {
        const name = typeof v === 'string' ? v.trim() : '';
        if (!name || name.length > PROVIDER_NAME_MAX) throw new ProviderRefusal(400, `название — от 1 до ${PROVIDER_NAME_MAX} знаков`);
        set.name = name;
      } else if (k === 'base_url') {
        const url = normalizeUrl(v);
        if (typeof url !== 'string') throw new ProviderRefusal(400, url.error);
        set.base_url = url;
      } else if (k === 'format') {
        if (!isProviderFormat(v)) throw new ProviderRefusal(400, 'формат — anthropic, openai-chat или openai-responses');
        set.format = v;
      } else if (k === 'currency') {
        if (!isPriceCurrency(v)) throw new ProviderRefusal(400, 'валюта — USD, RUB или CNY');
        set.currency = v;
      } else if (k === 'proxy' || k === 'sticky' || k === 'strict') {
        if (typeof v !== 'boolean') throw new ProviderRefusal(400, `${k} — true или false`);
        if (k === 'sticky' && v === false && this.service(p)?.sticky?.required) {
          throw new ProviderRefusal(400, `${p.name}: сервис требует метку сессии на каждом запросе — этот переключатель нельзя выключить`);
        }
        set[k] = v;
      } else if (k === 'body') {
        set.body = bodyOf(v);
      } else if (k === 'headers') {
        set.headers = headersOf(v);
      } else if (k === 'pool') {
        const po = obj(v);
        if (!po) throw new ProviderRefusal(400, 'pool — объект настроек ротации');
        const cur = effectivePool(p);
        const nextPool: ProviderPoolConfig = { ...cur };
        for (const [pk, pv] of Object.entries(po)) {
          if (pk === 'mode') {
            if (!isPoolMode(pv)) throw new ProviderRefusal(400, 'режим ротации — failover, session или round-robin');
            nextPool.mode = pv;
          } else if (pk === 'return_to_primary') {
            if (typeof pv !== 'boolean') throw new ProviderRefusal(400, 'return_to_primary — true или false');
            nextPool.return_to_primary = pv;
          } else if (pk === 'fallback_on_error') {
            if (typeof pv !== 'boolean') throw new ProviderRefusal(400, 'fallback_on_error — true или false');
            nextPool.fallback_on_error = pv;
          } else if (pk === 'cooldown_minutes') {
            if (pv === null) {
              delete nextPool.cooldown_minutes;
            } else if (typeof pv === 'number' && Number.isInteger(pv) && pv >= 1 && pv <= 1440) {
              nextPool.cooldown_minutes = pv;
            } else {
              throw new ProviderRefusal(400, 'пауза после ошибки — целое число от 1 до 1440 минут или пусто');
            }
          } else {
            throw new ProviderRefusal(400, `неизвестное поле ротации ${pk}`);
          }
        }
        set.pool = nextPool;
      } else if (k === 'key') {
        const key = typeof v === 'string' ? v.trim() : '';
        if (!KEY_RE.test(key)) throw new ProviderRefusal(400, 'ключ — строка без пробелов, как её дал сервис → скопируй его целиком');
        newKey = key;
        set.key_hint = keyHint(key);
        log.push(`провайдер «${p.name}»: новый ключ ${set.key_hint}`);
      } else throw new ProviderRefusal(400, `неизвестное поле ${k}`);
    }
    if (set.proxy) this.proxyFor({ proxy: true, name: p.name });
    let updatedKeyId: string | null = null;
    if (newKey !== null) {
      const existing = p.keys;
      const target = existing?.find((x) => x.id === 'default') ?? existing?.[0] ?? null;
      const slot = target ? keyStoreSlot(id, target) : id;
      try {
        await this.keys.set(slot, newKey);
      } catch (e) {
        throw new ProviderRefusal(500, `ключ не сохранён в диспетчере учётных данных Windows: ${(e as Error).message}`);
      }
      if (existing) {
        const hint = keyHint(newKey);
        if (target) {
          updatedKeyId = target.id;
          const nextKeys = existing.map((x) => (x.id === target.id ? { ...x, hint } : x));
          set.keys = nextKeys;
          set.key_hint = syncKeyHint(nextKeys);
        } else {
          updatedKeyId = 'default';
          const nextKeys: ProviderKeyMeta[] = [{ id: 'default', label: 'Основной', hint, enabled: true, added_at: this.now().toISOString(), legacy: true }];
          set.keys = nextKeys;
          set.key_hint = hint;
        }
      } else {
        updatedKeyId = 'default';
      }
    }
    const next = this.mutate(id, (x) => ({ ...x, ...set }));
    if (updatedKeyId) this.pool.resetKey(id, updatedKeyId);
    if (set.proxy !== undefined || set.key_hint !== undefined || set.base_url !== undefined) {
      this.catalogs.delete(id);
      this.invalidateUsage(id);
    }
    for (const l of log) this.o.log(l);
    if (Object.keys(set).some((k) => k !== 'key_hint')) this.o.log(`провайдер «${next.name}» изменён: ${Object.keys(set).filter((k) => k !== 'key_hint').join(', ')}`);
    return next;
  }

  // ---------- token pool keys (T-417) ----------

  /** Materializes legacy single key as an explicit `ProviderKeyMeta[]` list without modifying its Credential Manager slot. */
  private materializeKeys(p: Provider): ProviderKeyMeta[] {
    if (p.keys) return p.keys.map((k) => ({ ...k }));
    if (p.key_hint) {
      return [
        {
          id: 'default',
          label: 'Основной',
          hint: p.key_hint,
          enabled: true,
          added_at: p.checked_at ?? this.now().toISOString(),
          legacy: true,
        },
      ];
    }
    return [];
  }

  /** Parses one line of bulk key input: `key`, `Label | key`, `Label: key`, `Label = key`. */
  private parseBulkLine(raw: string): { label: string; key: string } {
    const line = raw.trim();
    const pipe = line.indexOf('|');
    if (pipe > 0) {
      return { label: line.slice(0, pipe).trim(), key: line.slice(pipe + 1).trim() };
    }
    const eq = /^([^:=]{1,40}?)\s*(?:=|:)\s+([^\s]+)$/.exec(line);
    if (eq && !/^https?$/i.test(eq[1].trim())) {
      return { label: eq[1].trim(), key: eq[2].trim() };
    }
    const colon = /^([^:\s][^:]{0,39}):([^\s]{8,})$/.exec(line);
    if (colon && !/^https?$/i.test(colon[1].trim())) {
      return { label: colon[1].trim(), key: colon[2].trim() };
    }
    return { label: '', key: line };
  }

  /** `POST /api/providers/:id/keys` — add one or many keys with in-memory deduplication and single batch KeyStore write. */
  async addKeys(id: string, body: unknown): Promise<ProviderKeysAddResponse> {
    const b = obj(body);
    if (!b) throw new ProviderRefusal(400, 'тело должно быть JSON-объектом');
    const p = this.get(id);

    const parsed: Array<{ key: string; label: string; line?: number }> = [];
    const errors: string[] = [];

    if (Array.isArray(b.keys)) {
      for (let i = 0; i < b.keys.length; i++) {
        const item = obj(b.keys[i]);
        const key = typeof item?.key === 'string' ? item.key.trim() : '';
        const label = typeof item?.label === 'string' ? item.label.trim() : '';
        if (!KEY_RE.test(key)) {
          errors.push(`строка ${i + 1}: ключ должен быть без пробелов (от 8 знаков)`);
          continue;
        }
        if (label.length > PROVIDER_KEY_LABEL_MAX) {
          errors.push(`строка ${i + 1}: метка длиннее ${PROVIDER_KEY_LABEL_MAX} знаков`);
          continue;
        }
        parsed.push({ key, label, line: i + 1 });
      }
    }
    if (typeof b.bulk === 'string') {
      const lines = b.bulk.split(/\r?\n/);
      for (let i = 0; i < lines.length; i++) {
        if (!lines[i].trim()) continue;
        const { label, key } = this.parseBulkLine(lines[i]);
        if (!KEY_RE.test(key)) {
          errors.push(`строка ${i + 1}: проверь формат — нужен ключ или «Метка | ключ»`);
          continue;
        }
        if (label.length > PROVIDER_KEY_LABEL_MAX) {
          errors.push(`строка ${i + 1}: метка длиннее ${PROVIDER_KEY_LABEL_MAX} знаков`);
          continue;
        }
        parsed.push({ key, label, line: i + 1 });
      }
    }
    if (!parsed.length && !errors.length) {
      throw new ProviderRefusal(400, 'добавь хотя бы один ключ');
    }
    if (!parsed.length && errors.length) {
      throw new ProviderRefusal(400, errors[0]);
    }

    const existing = this.materializeKeys(p);
    const existingSecrets = await this.pool.loadSecrets(p);
    const knownSecrets = new Set<string>(existingSecrets.values());
    const usedIds = new Set<string>(existing.map((k) => k.id));
    const usedLabels = new Set<string>(existing.map((k) => k.label.toLowerCase()).filter(Boolean));

    let skippedDuplicates = 0;
    const toWrite: Array<[string, string]> = [];
    const addedMetas: ProviderKeyMeta[] = [];
    const nowIso = this.now().toISOString();

    for (const item of parsed) {
      if (knownSecrets.has(item.key)) {
        skippedDuplicates++;
        continue;
      }
      if (existing.length + addedMetas.length >= PROVIDER_KEYS_MAX) {
        errors.push(`достигнут предел ${PROVIDER_KEYS_MAX} ключей на провайдера`);
        break;
      }
      knownSecrets.add(item.key);
      let kid = newId();
      while (usedIds.has(kid)) kid = newId();
      usedIds.add(kid);
      let label = item.label;
      if (!label) {
        let num = existing.length + addedMetas.length + 1;
        label = `Ключ ${num}`;
        while (usedLabels.has(label.toLowerCase())) {
          num++;
          label = `Ключ ${num}`;
        }
      }
      usedLabels.add(label.toLowerCase());
      const meta: ProviderKeyMeta = {
        id: kid,
        label,
        hint: keyHint(item.key),
        enabled: true,
        added_at: nowIso,
      };
      addedMetas.push(meta);
      toWrite.push([keyStoreSlot(id, meta), item.key]);
    }

    if (!addedMetas.length) {
      if (skippedDuplicates > 0 && !errors.length) {
        return { provider: p, added: 0, skipped_duplicates: skippedDuplicates, errors, runtime: this.pool.snapshot(p) };
      }
      throw new ProviderRefusal(400, errors[0] ?? 'новые ключи не добавлены');
    }

    try {
      await setKeysMany(this.keys, toWrite);
    } catch (e) {
      throw new ProviderRefusal(500, `ключи не сохранены в диспетчере учётных данных Windows: ${(e as Error).message}`);
    }

    const next = this.mutate(id, (x) => {
      const baseList = this.materializeKeys(x);
      const keys = [...baseList, ...addedMetas];
      return { ...x, keys, key_hint: syncKeyHint(keys) };
    });
    this.invalidateUsage(id);
    this.o.log(`провайдер «${p.name}»: добавлено ключей ${addedMetas.length}${skippedDuplicates ? ` (пропущено дублей: ${skippedDuplicates})` : ''}`);
    return {
      provider: next,
      added: addedMetas.length,
      skipped_duplicates: skippedDuplicates,
      errors,
      runtime: this.pool.snapshot(next),
    };
  }

  /** `PATCH /api/providers/:id/keys` — edit one key (`label`, `enabled`, `key`, `active`) or reorder keys (`order`). */
  async patchKeys(id: string, body: unknown): Promise<Provider> {
    const b = obj(body);
    if (!b) throw new ProviderRefusal(400, 'тело должно быть JSON-объектом');
    const p = this.get(id);
    const list = this.materializeKeys(p);

    if (Array.isArray(b.order)) {
      const byId = new Map(list.map((k) => [k.id, k]));
      const reordered: ProviderKeyMeta[] = [];
      for (const rawKid of b.order) {
        if (typeof rawKid !== 'string') continue;
        const found = byId.get(rawKid);
        if (found) {
          reordered.push(found);
          byId.delete(rawKid);
        }
      }
      for (const rest of byId.values()) reordered.push(rest);
      const next = this.mutate(id, (x) => ({ ...x, keys: reordered, key_hint: syncKeyHint(reordered) }));
      this.o.log(`провайдер «${p.name}»: изменён порядок ключей`);
      return next;
    }

    const kid = typeof b.id === 'string' ? b.id.trim() : '';
    if (!PROVIDER_KEY_ID_RE.test(kid)) throw new ProviderRefusal(400, 'нужен id ключа');
    const target = list.find((k) => k.id === kid);
    if (!target) throw new ProviderRefusal(404, 'ключа нет в пуле — обнови окно настроек');

    let nextLabel: string | undefined;
    let nextEnabled: boolean | undefined;
    let nextSecret: string | undefined;
    let makeActive = false;

    if (b.label !== undefined) {
      if (typeof b.label !== 'string' || b.label.trim().length > PROVIDER_KEY_LABEL_MAX) {
        throw new ProviderRefusal(400, `метка — до ${PROVIDER_KEY_LABEL_MAX} знаков`);
      }
      nextLabel = b.label.trim();
    }
    if (b.enabled !== undefined) {
      if (typeof b.enabled !== 'boolean') throw new ProviderRefusal(400, 'enabled — true или false');
      nextEnabled = b.enabled;
    }
    if (b.key !== undefined) {
      const secret = typeof b.key === 'string' ? b.key.trim() : '';
      if (!KEY_RE.test(secret)) throw new ProviderRefusal(400, 'ключ — строка без пробелов, как её дал сервис → скопируй его целиком');
      nextSecret = secret;
    }
    if (b.active !== undefined) {
      if (typeof b.active !== 'boolean') throw new ProviderRefusal(400, 'active — true или false');
      makeActive = b.active;
    }

    if (nextSecret !== undefined) {
      try {
        await this.keys.set(keyStoreSlot(id, target), nextSecret);
      } catch (e) {
        throw new ProviderRefusal(500, `ключ не сохранён в диспетчере учётных данных Windows: ${(e as Error).message}`);
      }
    }

    const next = this.mutate(id, (x) => {
      const keys = this.materializeKeys(x).map((k) => {
        if (k.id !== kid) return k;
        return {
          ...k,
          ...(nextLabel !== undefined ? { label: nextLabel } : {}),
          ...(nextEnabled !== undefined ? { enabled: nextEnabled } : {}),
          ...(nextSecret !== undefined ? { hint: keyHint(nextSecret) } : {}),
        };
      });
      return { ...x, keys, key_hint: syncKeyHint(keys) };
    });

    if (nextSecret !== undefined) {
      this.pool.resetKey(id, kid);
      this.invalidateUsage(id);
    }
    if (makeActive) {
      const updated = effectiveKeys(next).find((k) => k.id === kid);
      if (updated && updated.enabled) {
        this.pool.resetKey(id, kid);
        this.pool.setActiveKey(id, kid);
      }
    }
    if (nextEnabled !== undefined) {
      this.invalidateUsage(id);
    }
    return next;
  }

  /** `DELETE /api/providers/:id/keys?key=<keyId>` — remove one key from settings and Credential Manager. */
  async removeKey(id: string, keyId: string): Promise<Provider> {
    const p = this.get(id);
    const list = this.materializeKeys(p);
    const target = list.find((k) => k.id === keyId);
    if (!target) throw new ProviderRefusal(404, 'ключа нет в пуле — обнови окно настроек');
    const next = this.mutate(id, (x) => {
      const keys = this.materializeKeys(x).filter((k) => k.id !== keyId);
      return { ...x, keys, key_hint: syncKeyHint(keys) };
    });
    await this.keys.delete(keyStoreSlot(id, target)).catch((e: Error) => {
      this.o.log(`провайдер «${p.name}»: ключ ${keyId} не убран из диспетчера — ${e.message}`);
    });
    this.invalidateUsage(id);
    this.o.log(`провайдер «${p.name}»: удалён ключ ${target.label || target.hint}`);
    return next;
  }

  /** `POST /api/providers/:id/keys/reset` — clear temporary pauses/errors for one key or the whole pool. */
  resetKeys(id: string, body: unknown): ProviderKeysResetResponse {
    const p = this.get(id);
    const b = obj(body) ?? {};
    const keyId = typeof b.key === 'string' && b.key.trim() ? b.key.trim() : undefined;
    this.pool.resetKey(id, keyId);
    return { runtime: this.pool.snapshot(p) };
  }

  /** `GET /api/providers/:id/keys/status` — live runtime status of all keys and recent switch events. */
  keysStatus(id: string): ProviderPoolSnapshot {
    return this.pool.snapshot(this.get(id));
  }

  /** `POST /api/providers/:id/keys/check` — test one key or all enabled keys (bounded concurrency = 3, zero paid generation). */
  async checkKeys(id: string, body: unknown): Promise<ProviderKeysCheckResponse> {
    const p = this.get(id);
    const b = obj(body) ?? {};
    const onlyKeyId = typeof b.key === 'string' && b.key.trim() ? b.key.trim() : undefined;
    const metas = effectiveKeys(p);
    const targets = onlyKeyId ? metas.filter((k) => k.id === onlyKeyId) : metas.filter((k) => k.enabled);
    if (onlyKeyId && !targets.length) throw new ProviderRefusal(404, 'ключа нет в пуле — обнови окно настроек');
    const secrets = await this.pool.loadSecrets(p);
    const service = this.service(p);
    const proxy = this.proxyFor(p);
    const results: ProviderKeyCheckResult[] = new Array(targets.length);

    const checkOneKey = async (meta: ProviderKeyMeta): Promise<ProviderKeyCheckResult> => {
      const secret = secrets.get(meta.id);
      if (!secret) {
        this.pool.applyCheckResult(id, meta.id, { ok: false, status: 401, message: 'ключа нет в диспетчере учётных данных' });
        const rt = this.pool.snapshot(p).keys.find((x) => x.id === meta.id);
        return { id: meta.id, ok: false, status: rt?.status ?? 'invalid', message: 'ключа нет в диспетчере учётных данных' };
      }
      const host = hostOf(p.base_url);
      let url: string;
      let headers: Record<string, string>;
      if (service?.key_url) {
        url = service.key_url;
        headers = openaiHeaders(secret);
      } else if (p.format === 'anthropic') {
        url = `${p.base_url.replace(/\/+$/, '')}/v1/models`;
        headers = host === 'ollama.com' ? openaiHeaders(secret) : anthropicHeaders(secret);
      } else {
        url = `${p.base_url.replace(/\/+$/, '')}/models`;
        headers = openaiHeaders(secret);
      }
      let a: Awaited<ReturnType<typeof netRequest>>;
      try {
        a = await netRequest({ url, headers, proxy, timeoutMs: 20_000 });
      } catch (e) {
        const msg = (e as Error).message;
        return { id: meta.id, ok: false, status: this.pool.snapshot(p).keys.find((x) => x.id === meta.id)?.status ?? 'ready', message: msg };
      }
      const stop = stopWords(a, host, secret);
      if (stop) {
        this.pool.applyCheckResult(id, meta.id, { ok: false, status: a.status, message: stop });
        const rt = this.pool.snapshot(p).keys.find((x) => x.id === meta.id);
        return { id: meta.id, ok: false, status: rt?.status ?? 'invalid', message: stop };
      }
      if (a.status === 429) {
        const msg = `${host}: лимит запросов (429)`;
        this.pool.applyCheckResult(id, meta.id, { ok: false, status: 429, message: msg });
        const rt = this.pool.snapshot(p).keys.find((x) => x.id === meta.id);
        return { id: meta.id, ok: false, status: rt?.status ?? 'cooldown', message: msg };
      }
      if (a.status >= 200 && a.status < 300) {
        const usage = hasUsage(p) ? (parseOpenCodeGoUsage(a.json) ?? undefined) : undefined;
        const d = obj(obj(a.json)?.data);
        const remainingUsd = typeof d?.limit_remaining === 'number' && Number.isFinite(d.limit_remaining) ? d.limit_remaining : undefined;
        this.pool.applyCheckResult(id, meta.id, { ok: true, usage, remainingUsd });
        const rt = this.pool.snapshot(p).keys.find((x) => x.id === meta.id);
        const msg = service?.key_url ? keyLine(a.json) : 'ключ подошёл';
        return {
          id: meta.id,
          ok: rt?.status !== 'exhausted',
          status: rt?.status ?? 'ready',
          message: msg,
          ...(usage ? { usage } : {}),
          ...(remainingUsd !== undefined ? { remaining_usd: remainingUsd } : {}),
        };
      }
      const tail = refusalWords(a, secret);
      const msg = `${host}: сервис ответил ${a.status}${tail ? ` (${tail})` : ''}`;
      return { id: meta.id, ok: false, status: this.pool.snapshot(p).keys.find((x) => x.id === meta.id)?.status ?? 'ready', message: msg };
    };

    // Bounded concurrency = 3 to avoid triggering IP-level rate limits
    const concurrency = Math.min(3, Math.max(1, targets.length));
    let cursor = 0;
    await Promise.all(
      Array.from({ length: concurrency }, async () => {
        while (cursor < targets.length) {
          const i = cursor++;
          results[i] = await checkOneKey(targets[i]);
        }
      }),
    );

    return { provider: this.get(id), results, runtime: this.pool.snapshot(this.get(id)) };
  }

  private profilesOn(id: string, model?: string): ModelProfile[] {
    return readProfiles(this.o.settingsFile).filter((x) => x.provider === id && (model === undefined || x.model === model));
  }

  async remove(id: string): Promise<ProvidersResponse> {
    const p = this.get(id);
    const on = this.profilesOn(id);
    if (on.length) throw new ProviderRefusal(409, `на провайдере профиль «${on[0].name}» → сначала смени в нём модель или удали профиль`);
    this.jobs.get(id)?.run?.stop();
    const list = readProviders(this.o.settingsFile).filter((x) => x.id !== id);
    try {
      writeProviders(this.o.settingsFile, list);
    } catch (e) {
      throw new ProviderRefusal(500, `настройки не сохранены: ${(e as Error).message}`);
    }
    this.catalogs.delete(id);
    this.invalidateUsage(id);
    this.drafts.delete(id);
    this.jobs.delete(id);
    this.pool.pruneProvider(id);
    // Clean up both legacy single-key slot (`qed:provider:<id>`) and all pool key slots (`qed:provider:<id>:*`)
    const knownSlots = effectiveKeys(p).map((k) => keyStoreSlot(id, k));
    await deleteKeysByPrefix(this.keys, `${id}:`, knownSlots).catch((e: Error) =>
      this.o.log(`провайдер «${p.name}»: ключи пула не убраны из диспетчера учётных данных — ${e.message}`),
    );
    await this.keys.delete(id).catch((e: Error) => this.o.log(`провайдер «${p.name}»: ключ не убран из диспетчера учётных данных — ${e.message}`));
    this.o.log(`провайдер «${p.name}» удалён`);
    return this.list();
  }

  // ---------- models ----------

  async addModel(id: string, body: unknown): Promise<Provider> {
    const b = obj(body) ?? {};
    const mid = typeof b.model === 'string' ? b.model.trim() : '';
    if (!PROVIDER_MODEL_RE.test(mid)) throw new ProviderRefusal(400, `модель ${JSON.stringify(b.model ?? null)} — нужно имя модели, как его даёт сервис`);
    const p = this.get(id);
    if (p.models.some((m) => m.id === mid)) return p;
    if (p.models.length >= PROVIDER_MODELS_MAX) throw new ProviderRefusal(409, `моделей уже ${PROVIDER_MODELS_MAX} → убери ненужную`);
    const model = await this.fieldsOf(p, mid);
    const set = b.set === undefined ? null : this.parseSet(b.set, model, model.levels);
    // levels given by hand at once: the service's stay beside them for the model form (T-146)
    const found = set?.fields.includes('levels') ? { found_levels: [...model.levels] } : {};
    const next = set ? { ...model, ...set.values, ...found, edited: set.fields, sources: { ...model.sources, ...Object.fromEntries(set.fields.map((f) => [f, 'manual'])) } } : model;
    const saved = this.mutate(id, (x) => {
      if (x.models.some((m) => m.id === mid)) return x;
      const models = [...x.models, next];
      return { ...x, models, missing: missingOf(models, null) };
    });
    this.o.log(`провайдер «${p.name}»: добавлена модель ${mid}`);
    return saved;
  }

  /** The fields of model `mid` from the levels: the service's list (cached), the known service, models.dev. */
  private async fieldsOf(p: Provider, mid: string): Promise<ProviderModel> {
    const service = this.service(p);
    let listed: ListedModel | null = null;
    try {
      const key = await this.keyOf(p);
      listed = (await this.readList(p, key)).models.find((m) => m.id === mid) ?? null;
    } catch {
      listed = null;
    }
    const dev = await this.dev().catch(() => null);
    const draft = this.drafts.get(p.id)?.models.find((m) => m.id === mid);
    const auto = autoModel(mid, listed, service, dev, p.currency);
    return draft ? fillDocs(auto, draft) : auto;
  }

  /**
   * `set` of a model edit → the values and the fields they are; a wrong value → the refusal. `found` — the levels the
   * service gave (`foundLevels`): a level beyond them and the model's own is refused (T-146); null or [] — any.
   */
  private parseSet(v: unknown, m: ProviderModel, found: readonly ThinkLevel[] | null): { values: Partial<ProviderModel>; fields: ModelField[] } {
    const o = obj(v);
    if (!o) throw new ProviderRefusal(400, 'set — объект полей модели');
    const values: Partial<ProviderModel> = {};
    for (const [k, x] of Object.entries(o)) {
      if (!(MODEL_FIELDS as readonly string[]).includes(k)) throw new ProviderRefusal(400, `неизвестное поле модели ${k}`);
      if (k === 'name') {
        if (typeof x !== 'string' || !x.trim() || x.length > 120) throw new ProviderRefusal(400, 'название модели — от 1 до 120 знаков');
        values.name = x.trim();
      } else if (k === 'context' || k === 'output') {
        if (x !== null && !(typeof x === 'number' && Number.isInteger(x) && x > 0 && x <= 100_000_000)) throw new ProviderRefusal(400, `${k === 'context' ? 'окно' : 'выход'} — целое число токенов больше нуля`);
        values[k] = x as number | null;
      } else if (k === 'price') {
        const pr = obj(x);
        if (!pr) throw new ProviderRefusal(400, 'цены — объект { input, output, cache_read, cache_write } за 1M токенов');
        for (const f of ['input', 'output', 'cache_read', 'cache_write'])
          if (pr[f] !== undefined && pr[f] !== null && !(typeof pr[f] === 'number' && Number.isFinite(pr[f]) && (pr[f] as number) >= 0)) throw new ProviderRefusal(400, 'цена — число не меньше нуля или пусто');
        values.price = priceFromRaw({ ...m.price, ...pr }) as ModelPrice;
      } else if (k === 'levels') {
        if (!Array.isArray(x) || !x.every(isThinkLevel)) throw new ProviderRefusal(400, 'уровни — список из off, minimal, low, medium, high, xhigh, max');
        values.levels = orderLevels(x);
        const allowed = choosableLevels(found, m.levels);
        const alien = values.levels.find((l) => !allowed.includes(l));
        if (alien) throw new ProviderRefusal(400, `у модели нет уровня «${THINK_LEVEL_LABEL[alien]}» → отметь из уровней, что дал сервис`);
      } else if (k === 'default_level') {
        if (x !== null && !isThinkLevel(x)) throw new ProviderRefusal(400, 'уровень по умолчанию — один из уровней модели или пусто');
        values.default_level = x as ThinkLevel | null;
      }
    }
    const levels = values.levels ?? m.levels;
    const dflt = values.default_level !== undefined ? values.default_level : m.default_level;
    if (dflt && levels.length && !levels.includes(dflt)) {
      if (values.default_level !== undefined) throw new ProviderRefusal(400, `уровня «${THINK_LEVEL_LABEL[dflt]}» нет у модели → выбери из её уровней`);
      values.default_level = defaultLevelOf(levels);
    }
    return { values, fields: Object.keys(values) as ModelField[] };
  }

  async editModel(id: string, body: unknown): Promise<Provider> {
    const b = obj(body) ?? {};
    const mid = typeof b.model === 'string' ? b.model : '';
    const p = this.get(id);
    const m = p.models.find((x) => x.id === mid);
    if (!m) throw new ProviderRefusal(404, `модели ${mid} нет у провайдера — обнови окно настроек`);
    const reset = Array.isArray(b.reset) ? b.reset.filter((f): f is ModelField => (MODEL_FIELDS as readonly string[]).includes(f as string)) : [];
    if (b.reset !== undefined && !Array.isArray(b.reset)) throw new ProviderRefusal(400, 'reset — список полей');
    // the service's levels (T-146): kept beside levels set by hand; not kept (set by hand before) — read once more
    const setsLevels = obj(b.set)?.levels !== undefined;
    const known = foundLevels(m);
    const auto = reset.length || (setsLevels && !known) ? await this.fieldsOf(p, mid) : null;
    const found = reset.includes('levels') || !known ? (auto?.levels ?? null) : known;
    const set = b.set === undefined ? null : this.parseSet(b.set, m, found);
    const route = b.route === undefined ? undefined : this.parseRoute(p, b.route);
    const routed = route ? await this.routeFields(p, m, route) : route === null && m.route ? await this.fieldsOf(p, mid) : null;
    if (set) {
      const inUse = this.profilesOn(id, mid).find((x) => {
        const lvl = x.level ? profileThinkLevel(x.level) : null;
        return !!lvl && !!set.values.levels && !set.values.levels.includes(lvl);
      });
      if (inUse) throw new ProviderRefusal(409, `профиль «${inUse.name}» берёт уровень «${profileLevelLabel(inUse.level!)}» → сначала смени уровень в профиле`);
    }
    const next = this.mutate(id, (x) => {
      const models = x.models.map((cur) => {
        if (cur.id !== mid) return cur;
        let out: ProviderModel = { ...cur, sources: { ...cur.sources }, edited: [...cur.edited] };
        if (auto)
          for (const f of reset) {
            (out as unknown as Record<string, unknown>)[f] = auto[f];
            if (auto.sources[f]) out.sources[f] = auto.sources[f];
            else delete out.sources[f];
            out.edited = out.edited.filter((e) => e !== f);
          }
        // the levels are the service's again: nothing to keep beside them
        if (reset.includes('levels')) delete out.found_levels;
        if (route !== undefined) {
          if (route) out.route = route;
          else delete out.route;
          // the window, the output and the prices follow the chosen suppliers; without them — the list's again
          if (routed)
            for (const f of ROUTE_FIELDS) {
              if (out.edited.includes(f) || routed[f] === undefined) continue;
              (out as unknown as Record<string, unknown>)[f] = routed[f];
              const src: FieldSource | undefined = 'sources' in routed ? (routed as ProviderModel).sources[f] : 'list';
              if (src) out.sources[f] = src;
              else delete out.sources[f];
            }
        }
        if (set) {
          out = { ...out, ...set.values };
          for (const f of set.fields) {
            out.sources[f] = 'manual';
            if (!out.edited.includes(f)) out.edited.push(f);
          }
          if (set.fields.includes('levels') && found) out.found_levels = [...found];
        }
        return out;
      });
      return { ...x, models, missing: missingOf(models, null) };
    });
    const routeWords = route === undefined ? '' : route ? `; поставщики: ${route.order.join(', ')}${route.fallbacks ? ', потом любые' : ''}` : '; поставщика выбирает сервис';
    this.o.log(`провайдер «${p.name}»: модель ${mid} изменена${set ? `: ${set.fields.join(', ')}` : ''}${reset.length ? `; как было: ${reset.join(', ')}` : ''}${routeWords}`);
    return next;
  }

  /** `route` of a model edit (T-141): null or an empty list — the service chooses; else the tags, checked. */
  private parseRoute(p: Provider, v: unknown): ProviderRoute | null {
    if (v === null) return null;
    if (!hasEndpoints(p)) throw new ProviderRefusal(400, `у ${p.name} нет выбора поставщиков модели`);
    const o = obj(v);
    if (!o || !Array.isArray(o.order)) throw new ProviderRefusal(400, 'route — { order: [поставщики], fallbacks: true или false } или null');
    if (o.fallbacks !== undefined && typeof o.fallbacks !== 'boolean') throw new ProviderRefusal(400, 'fallbacks — true или false');
    const order: string[] = [];
    for (const t of o.order) {
      if (typeof t !== 'string' || !ROUTE_TAG_RE.test(t)) throw new ProviderRefusal(400, `поставщик ${JSON.stringify(t)} — его метка, как её пишет сервис (wafer/mxfp4)`);
      if (!order.includes(t)) order.push(t);
    }
    if (order.length > PROVIDER_ROUTE_MAX) throw new ProviderRefusal(400, `поставщиков больше ${PROVIDER_ROUTE_MAX} → отметь меньше или разреши любых`);
    return order.length ? { order, fallbacks: o.fallbacks === true } : null;
  }

  /**
   * The fields of model `m` on the chosen suppliers: the window and the output — the least of theirs (a session must fit
   * any of them), the prices — of the first one (dollars; a provider in another currency keeps its own). The suppliers
   * not read — nothing changes but the route.
   */
  private async routeFields(p: Provider, m: ProviderModel, r: ProviderRoute): Promise<RouteFields | null> {
    const list = await this.endpoints(p.id, m.id).catch(() => null);
    return list ? routeFieldsOf(list, r, p.currency) : null;
  }

  /** The suppliers of a model (T-141, `GET …/endpoints`): read from the service, kept `ENDPOINTS_TTL_MS`. */
  async endpoints(id: string, mid: string, refresh = false): Promise<ProviderEndpointsResponse> {
    return this.endpointsOf(this.get(id), mid, refresh);
  }

  /** The same of a provider not written yet (`applyAi`). */
  private async endpointsOf(p: Provider, mid: string, refresh = false): Promise<ProviderEndpointsResponse> {
    const id = p.id;
    const service = this.service(p);
    if (!hasEndpoints(p) || !service?.endpoints_url) throw new ProviderRefusal(404, `у ${p.name} нет выбора поставщиков модели`);
    if (!PROVIDER_MODEL_RE.test(mid)) throw new ProviderRefusal(400, `модель ${JSON.stringify(mid)} — нужно имя модели, как его даёт сервис`);
    const k = `${id}\n${mid}`;
    const kept = this.endpointLists.get(k);
    if (!refresh && kept && Date.now() - kept.at < ENDPOINTS_TTL_MS) return kept.resp;
    const url = service.endpoints_url.split('{model}').join(mid.split('/').map(encodeURIComponent).join('/'));
    let a: Awaited<ReturnType<typeof netRequest>>;
    try {
      a = await netRequest({ url, proxy: this.proxyFor(p), timeoutMs: 30_000 });
    } catch (e) {
      throw new ProviderRefusal(502, `${p.name}: поставщики не прочитаны — ${(e as Error).message}`);
    }
    if (a.status === 404) throw new ProviderRefusal(404, `${p.name} не знает модели ${mid} → проверь её id`);
    if (a.status !== 200) throw new ProviderRefusal(502, `${p.name}: поставщики не прочитаны — сервис ответил ${a.status}`);
    const resp: ProviderEndpointsResponse = { model: mid, endpoints: readEndpoints(a.json), fetched_at: this.now().toISOString() };
    this.endpointLists.set(k, { at: Date.now(), resp });
    return resp;
  }

  /** Live subscription usage limits of a provider or specific pool key (T-371, T-417): cached `USAGE_TTL_MS`, coalesced and version-guarded (M6). */
  async usage(id: string, refresh = false, keyId?: string): Promise<ProviderUsageResponse> {
    const p = this.get(id);
    const service = this.service(p);
    if (!hasUsage(p) || !service?.usage_url) throw new ProviderRefusal(404, `у ${p.name} нет чтения лимитов подписки`);
    const cacheKey = keyId ? `${id}:${keyId}` : id;
    const rev = this.usageRev.get(id) ?? 0;
    const kept = this.usageLists.get(cacheKey);
    if (!refresh && kept && Date.now() - kept.at < USAGE_TTL_MS) return kept.resp;
    const active = this.usageInflight.get(cacheKey);
    if (!refresh && active && active.rev === rev) return active.run;
    const run = this.fetchUsage(p, service.usage_url, rev, keyId, cacheKey).finally(() => {
      if (this.usageInflight.get(cacheKey)?.run === run) this.usageInflight.delete(cacheKey);
    });
    this.usageInflight.set(cacheKey, { rev, run });
    return run;
  }

  private async fetchUsage(p: Provider, url: string, rev: number, keyId: string | undefined, cacheKey: string): Promise<ProviderUsageResponse> {
    const key = await this.keyOf(p, keyId);
    let a: Awaited<ReturnType<typeof netRequest>>;
    try {
      a = await netRequest({ url, headers: openaiHeaders(key), proxy: this.proxyFor(p), timeoutMs: 15_000 });
    } catch (e) {
      throw new ProviderRefusal(502, `${p.name}: лимиты не прочитаны — ${(e as Error).message}`);
    }
    const stop = stopWords(a, p.name, key);
    if (stop) throw new ProviderRefusal(a.status, stop);
    if (a.status === 429) throw new ProviderRefusal(429, `${p.name}: слишком много запросов — попробуй позже`);
    if (a.status !== 200) throw new ProviderRefusal(502, `${p.name}: лимиты не прочитаны — сервис ответил ${a.status}`);
    const windows = parseOpenCodeGoUsage(a.json);
    if (!windows) throw new ProviderRefusal(502, `${p.name}: ответ лимитов не читается`);
    const resp: ProviderUsageResponse = { windows, fetched_at: this.now().toISOString() };
    const effectiveKid = keyId ?? this.pool.snapshot(p).active_key ?? effectiveKeys(p)[0]?.id;
    if (effectiveKid) this.pool.applyUsage(p.id, effectiveKid, windows);
    if ((this.usageRev.get(p.id) ?? 0) === rev && this.read().some((x) => x.id === p.id)) {
      this.usageLists.set(cacheKey, { at: Date.now(), resp });
    }
    return resp;
  }

  removeModel(id: string, mid: string): Provider {
    const p = this.get(id);
    if (!p.models.some((m) => m.id === mid)) return p;
    const on = this.profilesOn(id, mid);
    if (on.length) throw new ProviderRefusal(409, `на модели профиль «${on[0].name}» → сначала смени в нём модель или удали профиль`);
    const next = this.mutate(id, (x) => {
      const models = x.models.filter((m) => m.id !== mid);
      return { ...x, models, missing: models.length ? missingOf(models, null) : x.missing };
    });
    this.o.log(`провайдер «${p.name}»: убрана модель ${mid}`);
    return next;
  }

  // ---------- check ----------

  async check(id: string, body: unknown): Promise<ProviderReport> {
    const b = obj(body) ?? {};
    const model = typeof b.model === 'string' && b.model ? b.model : undefined;
    const key = `${id}\n${model ?? ''}`;
    const running = this.checking.get(key);
    if (running) return running;
    const run = (model ? this.checkOne(id, model) : this.checkConnection(id)).finally(() => this.checking.delete(key));
    this.checking.set(key, run);
    return run;
  }

  private async checkConnection(id: string): Promise<ProviderReport> {
    const p = this.get(id);
    const key = await this.keyOf(p);
    // Recognize newly built-in services for legacy providers saved with service: null or a missing learned file (m1, T-371, T-404)
    const currentService = this.service(p);
    const recognized = currentService ? null : serviceOfUrl(p.base_url, this.env);
    const service = currentService ?? recognized;
    const proxy = this.proxyFor(p);
    const found = await detectFormat(p.base_url, service, { key, proxy }, p.format);
    if ('error' in found) {
      const next = this.mutate(id, (x) => ({ ...x, checked_at: this.now().toISOString(), error: found.error }));
      return { provider: next, lines: [found.error] };
    }
    const lines = [...(recognized ? [`узнал сервис: ${recognized.name}`] : []), ...found.lines];
    let listed: ListedModel[] | null = null;
    const probeProvider = recognized ? { ...p, service: recognized.id, base_url: found.base } : { ...p, base_url: found.base };
    const [r, dev] = await Promise.all([this.readList(probeProvider, key, true).catch((e: Error) => e), this.dev().catch(() => null)]);
    if (r instanceof Error) lines.push(`список моделей не получен: ${r.message}`);
    else {
      listed = r.models;
      lines.push(`моделей в списке: ${r.models.length} (${r.source})`);
    }
    const fresh = new Map<string, ProviderModel>();
    for (const m of p.models) {
      const auto = autoModel(m.id, listed?.find((x) => x.id === m.id) ?? null, service, dev, p.currency);
      fresh.set(m.id, auto);
    }
    let changed = 0;
    const next = this.mutate(id, (x) => {
      const models = x.models.map((cur) => {
        const auto = fresh.get(cur.id);
        if (!auto) return cur;
        const out: ProviderModel = { ...cur, sources: { ...cur.sources } };
        for (const f of MODEL_FIELDS) {
          // by hand, or the suppliers chosen (T-141): their window and prices, not the list's cheapest
          if (cur.edited.includes(f) || (cur.route && (ROUTE_FIELDS as readonly string[]).includes(f))) continue;
          const v = auto[f];
          const empty = v == null || (Array.isArray(v) && !v.length) || (f === 'price' && (v as ModelPrice).input == null && (v as ModelPrice).output == null) || (f === 'name' && v === cur.id);
          // a field the documentation filled stays until the levels give one of their own
          if (empty) continue;
          if (JSON.stringify(cur[f]) !== JSON.stringify(v)) changed++;
          (out as unknown as Record<string, unknown>)[f] = v;
          if (auto.sources[f]) out.sources[f] = auto.sources[f];
        }
        // levels set by hand: the service's fresh ones beside them, for the model form (T-146)
        if (cur.edited.includes('levels') && auto.levels.length) out.found_levels = [...auto.levels];
        if (out.default_level && !out.levels.includes(out.default_level)) out.default_level = defaultLevelOf(out.levels);
        return out;
      });
      const rest = { ...x };
      delete rest.error;
      return {
        ...rest,
        ...(recognized ? { service: recognized.id, notes: freshNotes(x.notes, recognized), ...(recognized.sticky?.required ? { sticky: true } : {}) } : {}),
        format: found.format,
        base_url: found.base,
        models,
        missing: missingOf(models, listed),
        checked_at: this.now().toISOString(),
      };
    });
    if (recognized) this.invalidateUsage(id);
    if (p.models.length) lines.push(changed ? `обновлено полей у моделей: ${changed}` : 'поля моделей не изменились');
    const bridgeLine = formatLine(found.format, next.service);
    if (bridgeLine) lines.push(bridgeLine);
    if (next.missing.length) lines.push(`Не получилось достать: ${next.missing.join(', ')}`);
    this.o.log(`провайдер «${p.name}» проверен: ${PROVIDER_FORMAT_LABEL[found.format]}`);
    return { provider: next, lines };
  }

  private async checkOne(id: string, mid: string): Promise<ProviderReport> {
    const p = this.get(id);
    const m = p.models.find((x) => x.id === mid);
    if (!m) throw new ProviderRefusal(404, `модели ${mid} нет у провайдера — обнови окно настроек`);
    if (!p.format) throw new ProviderRefusal(409, `${p.name}: формат не определён → сначала «Проверить подключение»`);
    const key = await this.keyOf(p);
    const service = this.service(p);
    const sticky = effectiveSticky(p, service);
    const session = `qed-check-${randomUUID()}`;
    const result = await checkModel({
      format: p.format,
      base: p.base_url,
      model: m,
      service,
      body: withRoute(p.body, m),
      headers: p.headers,
      sticky: sticky
        ? {
            body: sticky.body ? (withSession(sticky.body, session) as Record<string, unknown>) : undefined,
            headers: sticky.headers ? (withSession(sticky.headers, session) as Record<string, string>) : undefined,
          }
        : null,
      ctx: { key, proxy: this.proxyFor(p), cacheWaitMs: this.o.cacheWaitMs },
      now: () => this.now(),
    });
    const lines = checkLines(result);
    let confirmed = false;
    const next = this.mutate(id, (x) => ({
      ...x,
      models: x.models.map((cur) => {
        if (cur.id !== mid) return cur;
        const out: ProviderModel = { ...cur, check: result, sources: { ...cur.sources } };
        if (result.ok)
          for (const f of MODEL_FIELDS)
            if (out.sources[f] === 'docs') {
              out.sources[f] = 'service';
              confirmed = true;
            }
        return out;
      }),
    }));
    if (result.ok && (confirmed || this.drafts.has(id))) {
      const learned = this.learn(next);
      if (learned) lines.push(`описание сервиса сохранено: в следующий раз ${learned.name} узнаётся сразу`);
    }
    this.o.log(`провайдер «${p.name}»: модель ${mid} проверена — ${result.ok ? 'отвечает' : `не отвечает (${result.error ?? 'без причины'})`}`);
    return { provider: next, lines };
  }

  /** A provider the documentation filled and a check confirmed → a known service of this machine. */
  private learn(p: Provider): ServiceInfo | null {
    const draft = this.drafts.get(p.id);
    const known = this.service(p);
    if (known && !draft) return null;
    const host = hostOf(p.base_url);
    const mergedModels = new Map<string, CatalogModel>((known?.models ?? []).map((m) => [m.id, m]));
    for (const m of p.models) {
      mergedModels.set(m.id, { id: m.id, name: m.name, context: m.context, output: m.output, price: m.price, levels: m.levels });
    }
    const draftSticky =
      draft?.sticky_header || draft?.sticky_body_field
        ? {
            ...(draft.sticky_body_field ? { body: { [draft.sticky_body_field]: '{session}' } } : {}),
            ...(draft.sticky_header ? { headers: { [draft.sticky_header]: '{session}' } } : {}),
          }
        : undefined;
    // Preserve every built-in field (paths, catalog_url, key_url, usage_url, models_dev, both base/openai urls, mandatory sticky) (M1, T-371)
    const sticky = known?.sticky?.required ? known.sticky : (draftSticky ?? known?.sticky);
    const s: ServiceInfo = {
      ...(known ?? {}),
      id: known?.id ?? host,
      name: known?.name ?? p.name,
      hosts: known?.hosts ?? [host],
      format: known?.format ?? p.format ?? 'anthropic',
      ...(p.format === 'anthropic' ? { base_url: known?.base_url ?? p.base_url } : known?.base_url ? { base_url: known.base_url } : {}),
      ...(p.format !== 'anthropic' ? { openai_url: known?.openai_url ?? p.base_url } : known?.openai_url ? { openai_url: known.openai_url } : {}),
      currency: p.currency,
      catalog: known?.catalog ?? 'models',
      levels: known?.levels ?? { kind: 'effort' },
      ...(sticky ? { sticky } : {}),
      cache: draft?.cache && draft.cache !== 'unknown' ? draft.cache : (known?.cache ?? 'auto'),
      notes: p.notes,
      models: [...mergedModels.values()],
    };
    try {
      saveLearned(s, this.env);
    } catch (e) {
      this.o.log(`описание сервиса ${s.name} не сохранено: ${(e as Error).message}`);
      return null;
    }
    this.drafts.delete(p.id);
    if (p.service !== s.id) this.mutate(p.id, (x) => ({ ...x, service: s.id }));
    this.o.log(`сервис ${s.name} сохранён как известный (${s.hosts.join(', ')})`);
    return s;
  }

  // ---------- the documentation ----------

  docsJob(id: string): DocsJob {
    const j = this.jobs.get(id);
    if (!j) throw new ProviderRefusal(404, 'разбор документации не запускали');
    return view(j);
  }

  startDocs(id: string): DocsJob {
    const p = this.get(id);
    const running = this.jobs.get(id);
    if (running?.state === 'running') return view(running);
    const cfg = this.chatModel();
    const who = AGENT_WHO[cfg.agent];
    const outgoingProxy = this.runProxy(cfg.agent, p.proxy);
    const job: Job = { provider: id, state: 'running', started: this.now().toISOString(), lines: [`${who} ищет документацию сервиса — это несколько минут`], run: null };
    this.jobs.set(id, job);
    const catalogIds = this.catalogs.get(id)?.models.map((m) => m.id) ?? [];
    const run = (this.o.docs ?? runDocs)({
      prompt: docsPrompt(p, catalogIds, cfg.agent),
      ...cfg,
      ...outgoingProxy,
      cwd: os.tmpdir(),
    });
    job.run = run;
    this.o.log(`провайдер «${p.name}»: разбор документации запущен (${who})`);
    void run.done.then(({ result, error }) => {
      if (this.jobs.get(id) !== job || job.state !== 'running') return;
      job.finished = this.now().toISOString();
      job.run = null;
      if (!result) {
        job.state = error === STOPPED ? 'stopped' : 'failed';
        job.lines = [error ?? `${who} не дал ответа`];
        this.o.log(`провайдер «${p.name}»: разбор документации — ${job.lines[0]}`);
        return;
      }
      try {
        job.lines = this.applyDocs(id, result, who);
        job.state = 'done';
      } catch (e) {
        job.state = 'failed';
        job.lines = [e instanceof ProviderRefusal ? e.message : `не применён: ${(e as Error).message}`];
      }
      this.o.log(`провайдер «${p.name}»: разбор документации — ${job.lines[0] ?? ''}`);
    });
    return view(job);
  }

  stopDocs(id: string): DocsJob {
    const j = this.jobs.get(id);
    if (!j) throw new ProviderRefusal(404, 'разбор документации не запускали');
    if (j.state === 'running') {
      j.run?.stop();
      j.state = 'stopped';
      j.finished = this.now().toISOString();
      j.lines = ['разбор остановлен'];
      j.run = null;
    }
    return view(j);
  }

  /** The draft over the provider: empty fields only (and never a hand-set one), marked «из документации». */
  applyDocs(id: string, r: DocsResult, who = 'Claude'): string[] {
    if (!r.found && !r.models.length) return [`документацию сервиса ${who} не нашёл → впиши поля руками`];
    this.drafts.set(id, r);
    const lines: string[] = [];
    let filled = 0;
    let added = 0;
    const next = this.mutate(id, (x) => {
      let models = x.models.map((cur) => {
        const d = r.models.find((m) => m.id === cur.id);
        if (!d) return cur;
        const out = fillDocs(cur, d);
        filled += Object.keys(out.sources).filter((f) => out.sources[f as ModelField] === 'docs' && cur.sources[f as ModelField] !== 'docs').length;
        return out;
      });
      if (!models.length && r.models.length) {
        models = r.models.slice(0, 10).map((d) => fillDocs(autoModel(d.id, null, null, null, x.currency), d));
        added = models.length;
      }
      const out: Provider = { ...x, models, notes: [...new Set([...x.notes, ...r.notes])].slice(0, 20) };
      if (!x.format && r.format && r.format !== 'none') {
        out.format = r.format;
        const base = r.format === 'anthropic' ? r.anthropic_base_url : r.openai_base_url;
        if (base) out.base_url = base;
        lines.push(`формат по документации: ${PROVIDER_FORMAT_LABEL[r.format]} → «Проверить подключение» подтвердит`);
      }
      if (r.currency && !x.models.some((m) => m.edited.includes('price'))) out.currency = r.currency;
      if ((r.sticky_header || r.sticky_body_field) && !this.service(x)?.sticky) lines.push('сервис держит разговор у одного поставщика по своему ключу — включи «Держать сессию у одного поставщика»');
      out.missing = missingOf(models, null);
      return out;
    });
    // the list «Добавить модель» shows takes the documentation's models too
    this.catalogs.delete(id);
    if (added) lines.unshift(`добавлены модели из документации: ${added} — проверь их`);
    if (filled) lines.unshift(`заполнено из документации полей: ${filled} — помечены «не проверено» до «Проверить»`);
    if (!added && !filled) lines.unshift('новых полей документация не дала');
    if (next.missing.length) lines.push(`Всё ещё нет: ${next.missing.join(', ')}`);
    if (r.sources.length) lines.push(`источник: ${r.sources[0]}`);
    return lines;
  }

  /**
   * The agent, model and effort of the network runs (T-143, T-283): follows the active main agent (`chat_agent`).
   * Claude runs without `--model` (Claude Code's own default) with `chat_effort`; Codex and Antigravity use their
   * own configured model/profile (ignoring QED provider models for Codex, which lack built-in web search).
   */
  private chatModel(): { agent: AgentKind; model: string; effort: string } {
    const s = readSettings(this.o.settingsFile);
    const agent = s.chat_agent;
    if (agent === 'codex') {
      const prof = s.codex_profile ? readProfiles(this.o.settingsFile).find((p) => p.id === s.codex_profile && profileAgent(p) === 'codex') : null;
      const model = prof ? (prof.provider ? '' : prof.model) : s.codex_provider ? '' : (s.codex_model ?? '');
      const effort = (prof?.level ? profileCodexEffort(prof.level) : null) ?? s.codex_effort ?? '';
      return { agent, model, effort };
    }
    if (agent === 'antigravity') {
      const prof = s.agy_profile ? readProfiles(this.o.settingsFile).find((p) => p.id === s.agy_profile && profileAgent(p) === 'antigravity') : null;
      const model = prof ? (prof.provider ? '' : prof.model) : s.agy_provider ? '' : (s.agy_model ?? '');
      const effort = (isAgyEffort(prof?.level) ? prof.level : null) ?? s.agy_effort ?? '';
      return { agent, model, effort };
    }
    return { agent: 'claude', model: '', effort: s.chat_effort ?? '' };
  }

  /** A child CLI that cannot use a mandatory proxy must not be launched directly. In split mode follows the chosen agent's route. */
  private runProxy(agent: AgentKind, required: boolean) {
    let net;
    try {
      net = networkFromRaw(networkFile(this.o.settingsFile));
    } catch (e) {
      throw new ProviderRefusal(400, (e as Error).message);
    }
    let route;
    if (net.scope === 'split') {
      try {
        route = savedAgentNetwork(this.o.settingsFile, agent);
      } catch (e) {
        throw new ProviderRefusal(400, (e as Error).message);
      }
    } else {
      route = this.networkFor({ proxy: required, name: 'Чтение документации' });
    }
    const { configured, proxy } = route;
    if (!proxy) return { proxy: null, configuredNetwork: configured };
    const url = agent === 'antigravity' ? proxyLine(proxy) : proxyUrl(proxy);
    if (!url && !proxy.allowDirect) throw new ProviderRefusal(400, 'чтение документации требует прокси HTTP или HTTPS → проверь настройки сети');
    return { proxy: url, configuredNetwork: configured };
  }

  // ---------- «Пояснить нейронке» (T-143) ----------

  aiSetups(): AiSetupsResponse {
    return { setups: [...this.aiJobs.values()].map(aiView) };
  }

  /**
   * The person's words → a `claude -p` run in the background (`POST /api/providers/ai` answers at once); its end — a
   * notification. `provider` — the open provider the words are about; a key — kept in memory until the answer is set.
   */
  startAi(body: unknown): AiSetup {
    const b = obj(body);
    if (!b) throw new ProviderRefusal(400, 'тело должно быть JSON-объектом');
    const text = typeof b.text === 'string' ? b.text.trim() : '';
    if (!text) throw new ProviderRefusal(400, 'пояснения нет → напиши или надиктуй, какой сервис и какие модели нужны');
    if (text.length > AI_SETUP_TEXT_MAX) throw new ProviderRefusal(400, `пояснение длиннее ${AI_SETUP_TEXT_MAX} знаков → сократи его`);
    if (b.provider !== undefined && b.provider !== null && typeof b.provider !== 'string') throw new ProviderRefusal(400, 'provider — id провайдера');
    const target = typeof b.provider === 'string' ? this.get(b.provider) : null;
    let key: string | null = null;
    if (typeof b.key === 'string' && b.key.trim()) {
      key = b.key.trim();
      if (!KEY_RE.test(key)) throw new ProviderRefusal(400, 'ключ — строка без пробелов, как её дал сервис → скопируй его целиком');
    } else if (b.key !== undefined && b.key !== null && b.key !== '') throw new ProviderRefusal(400, 'ключ — строка без пробелов, как её дал сервис');
    if (b.proxy !== undefined && typeof b.proxy !== 'boolean') throw new ProviderRefusal(400, 'proxy — true или false');
    const proxy = target ? target.proxy : b.proxy === true;
    if (proxy) this.proxyFor({ proxy: true, name: target?.name ?? 'Провайдер' });
    const cfg = this.chatModel();
    const outgoingProxy = this.runProxy(cfg.agent, proxy);
    const running = [...this.aiJobs.values()].filter((j) => j.state === 'running');
    if (target && running.some((j) => j.provider === target.id)) throw new ProviderRefusal(409, `«${target.name}» нейросеть уже настраивает → дождись её или останови`);
    if (running.length >= AI_RUNNING_MAX) throw new ProviderRefusal(409, `нейросеть уже настраивает ${AI_RUNNING_MAX} провайдера → дождись одного из них`);
    let id = newId();
    while (this.aiJobs.has(id)) id = newId();
    const job: AiJob = {
      id,
      text,
      state: 'running',
      started: this.now().toISOString(),
      lines: ['нейросеть ищет сервис и его параметры — это несколько минут; окно настроек можно закрыть'],
      provider: target?.id ?? null,
      run: null,
      key,
      proxy,
    };
    this.aiJobs.set(id, job);
    this.trimAi();
    const who = AGENT_WHO[cfg.agent];
    const run = (this.o.docs ?? runDocs)({
      prompt: aiPrompt(text, this.read(), target, !!key || !!target?.key_hint, cfg.agent),
      ...cfg,
      ...outgoingProxy,
      cwd: os.tmpdir(),
      timeoutMs: AI_TIMEOUT_MS,
    });
    job.run = run;
    this.o.log(`нейросеть (${who}) настраивает ${target ? `провайдера «${target.name}»` : 'провайдера'}: ${text.slice(0, 120).replace(/\s+/g, ' ')}`);
    void run.done.then(async ({ result, error }) => {
      if (this.aiJobs.get(id) !== job || job.state !== 'running') return;
      job.run = null;
      try {
        if (!result) throw new ProviderRefusal(502, error ?? `${who} не дал ответа`);
        const r = await this.applyAi(job, result);
        if (!r || job.state !== 'running') return;
        this.endAi(job, 'done', r.lines, r.provider.id);
        this.o.notify?.('info', `Нейросеть настроила «${r.provider.name}» → проверь его в настройках, «Модели», и сохрани`, `provider-ai-${id}`);
      } catch (e) {
        if (job.state !== 'running') return;
        const why = e instanceof Error ? e.message : String(e);
        if (why === STOPPED) return this.endAi(job, 'stopped', ['настройка остановлена'], job.provider);
        this.endAi(job, 'failed', [why], job.provider);
        this.o.notify?.('warn', `Нейросеть не настроила провайдера: ${why}`, `provider-ai-${id}`);
      } finally {
        job.key = null;
      }
    });
    return aiView(job);
  }

  /** A run going — stopped (kept as «остановлена»); one that ended — forgotten. */
  dropAi(id: string): AiSetupsResponse {
    const j = this.aiJobs.get(id);
    if (!j) throw new ProviderRefusal(404, 'такой настройки нейросетью нет — обнови окно настроек');
    if (j.state === 'running') {
      j.run?.stop();
      this.endAi(j, 'stopped', ['настройка остановлена'], j.provider);
    } else this.aiJobs.delete(id);
    return this.aiSetups();
  }

  private endAi(job: AiJob, state: AiSetup['state'], lines: string[], provider: string | null): void {
    job.state = state;
    job.finished = this.now().toISOString();
    job.lines = lines;
    job.provider = provider;
    job.run = null;
    job.key = null;
    this.o.log(`нейросеть: настройка ${state === 'done' ? 'применена' : state === 'stopped' ? 'остановлена' : 'не удалась'} — ${lines[0] ?? ''}`);
  }

  /** At most `AI_SETUPS_KEPT`: the oldest that ended go first. */
  private trimAi(): void {
    for (const [id, j] of this.aiJobs) {
      if (this.aiJobs.size <= AI_SETUPS_KEPT) return;
      if (j.state !== 'running') this.aiJobs.delete(id);
    }
  }

  /**
   * The network's answer on a provider (T-143): the one it was asked about, the one of the list its words were about, or
   * a new one. With a key, QED's own requests check it: the address and the format (`detectFormat`), the models by the
   * service's list (an id it got a little wrong is mended by the list), the suppliers by the model's endpoints. Fields set
   * by hand stay; the list's facts win over the network's; its choices — the default level, the suppliers, the request
   * settings — are set. The provider keeps `pending` until «Сохранить» or «Вернуть как было». null — stopped on the way.
   */
  private async applyAi(job: AiJob, r: DocsResult): Promise<{ provider: Provider; lines: string[] } | null> {
    const all = this.read();
    const asked = job.provider ? (all.find((p) => p.id === job.provider) ?? null) : null;
    if (job.provider && !asked) throw new ProviderRefusal(404, 'провайдера удалили, пока нейросеть его настраивала');
    const target = asked ?? (r.target ? (all.find((p) => p.id === r.target) ?? null) : null);
    if (r.format === 'none') throw new ProviderRefusal(422, `${r.name || 'сервис'} не годится для сессий: нет вызова инструментов`);
    const found = baseOf(r);
    if (!target && !found)
      throw new ProviderRefusal(422, r.found || r.models.length ? 'нейросеть не нашла адрес API сервиса → поясни иначе: название сервиса и его сайт' : 'нейросеть не нашла такой сервис → поясни иначе: название сервиса и его сайт');
    let base = found?.base ?? target!.base_url;
    let format: ProviderFormat | null = found?.format ?? target?.format ?? null;
    const service = serviceOfUrl(base, this.env) ?? (target && base === target.base_url ? this.service(target) : null);
    if (service?.format === 'none') throw new ProviderRefusal(422, `${service.name} не годится для сессий: ${service.notes[0] ?? 'нет вызова инструментов'}`);
    const sameBase = (a: string, b: string) => a.trim().replace(/\/+$/, '').toLowerCase() === b.trim().replace(/\/+$/, '').toLowerCase();
    const keepOpenAi =
      !!target &&
      (target.format === 'openai-chat' || target.format === 'openai-responses') &&
      (!found || (found.format !== 'anthropic' && sameBase(found.base, target.base_url)));
    // a known service's address for Claude Code is its own: the network may give its site or its OpenAI root,
    // unless an existing provider intentionally uses an OpenAI format and the AI did not ask to switch it (M4, T-371)
    if (!keepOpenAi && service?.format === 'anthropic' && service.base_url && format !== 'anthropic') {
      base = service.base_url;
      format = 'anthropic';
    }
    const name = (target?.name ?? (service?.name || r.name || hostOf(base))).slice(0, PROVIDER_NAME_MAX);
    const pid = target?.id ?? this.freeId();
    const viaProxy = target ? target.proxy : job.proxy;
    const proxy = this.proxyFor({ proxy: viaProxy, name });
    const currency: PriceCurrency = target?.currency ?? service?.currency ?? r.currency ?? 'USD';
    const lines: string[] = [...r.summary];
    /** what the person must do (T-182): the network's, then what QED's requests found; «Тебе» of the mark, first */
    const todo: string[] = [...r.todo];
    const shell = (): Provider => ({
      ...(target ?? emptyProvider(pid, name)),
      id: pid,
      base_url: base,
      format,
      service: service?.id ?? null,
      proxy: viaProxy,
      currency,
    });

    // QED's own requests: the address and the key, the list of models. Neither a saved key (T-185, N9) nor a freshly
    // pasted `job.key` (T-279 H6) is sent automatically to a host chosen only by the network without user confirmation.
    let key: string | null = null;
    let withheld = false;
    if (job.key) {
      const confirmed = (target ? sameServer(base, target.base_url) : false) || hostNamedByUser(job.text, base);
      if (confirmed) key = job.key;
      else {
        withheld = true;
        lines.push(`адрес ${hostOf(base)} выбрала нейросеть — новый ключ туда не отправлен, адрес и модели не проверены`);
        todo.push(`проверь адрес ${hostOf(base)} и нажми «Проверить подключение»`);
      }
    } else if (target?.key_hint) {
      if (sameServer(base, target.base_url)) key = await this.keys.get(target.id).catch(() => null);
      else {
        withheld = true;
        lines.push(`адрес сменился на ${hostOf(base)} — сохранённый ключ туда не отправлен, адрес и модели не проверены`);
        todo.push(`проверь адрес ${hostOf(base)} и нажми «Проверить подключение»`);
      }
    }
    let checked = false;
    let listed: ListedModel[] | null = null;
    const dev = await this.dev().catch(() => null);
    if (key) {
      const det = await detectFormat(base, service, { key, proxy, cacheWaitMs: this.o.cacheWaitMs }, keepOpenAi ? target.format : format);
      if ('error' in det) lines.push(`адрес не подтвердился запросом: ${det.error}`);
      else {
        base = det.base;
        format = det.format;
        checked = true;
        lines.push(...det.lines);
        const got = await this.readList(shell(), key, true).catch((e: Error) => e);
        if (got instanceof Error) lines.push(`список моделей не получен: ${got.message}`);
        else listed = got.models.map((m) => completeModel(m, dev, service, currency));
      }
    } else if (!withheld) {
      lines.push('ключа нет — адрес и модели не проверены запросами');
      todo.push('впиши ключ в строку «Ключ» и нажми «Проверить подключение»');
    }
    if (job.state !== 'running') return null;

    // the models: an id the list does not know is mended when the list has one close to it
    const asks: Array<{ d: DocsModel; inList: ListedModel | null }> = [];
    for (const d0 of r.models) {
      let d = d0;
      let inList: ListedModel | null = null;
      if (listed) {
        inList = listed.find((x) => x.id === d.id) ?? null;
        if (!inList) {
          const near = nearModels(listed, d.id);
          if (near.length === 1) {
            lines.push(`id модели ${d.id} исправлен по списку сервиса: ${near[0].id}`);
            d = { ...d, id: near[0].id };
            inList = near[0];
          } else todo.push(`проверь id модели ${d.id}: его нет в списке сервиса`);
        }
      }
      if (!asks.some((a) => a.d.id === d.id)) asks.push({ d, inList });
    }
    // the suppliers it chose: each tag checked by the model's endpoints (they need no key)
    const routes = new Map<string, AiRoute>();
    for (const a of asks) {
      if (!a.d.route) continue;
      if (!hasEndpoints({ service: service?.id ?? null })) {
        lines.push(`поставщика у ${a.d.id} не выбрать: ${name} выбирает его сам`);
        continue;
      }
      const eps = await this.endpointsOf(shell(), a.d.id).catch((e: Error) => e);
      if (eps instanceof Error) {
        lines.push(`поставщики ${a.d.id} не проверены: ${eps.message}`);
        routes.set(a.d.id, { route: a.d.route, fields: null });
        continue;
      }
      const ok = a.d.route.order.filter((t) => eps.endpoints.some((e) => e.tag === t || e.tag.startsWith(`${t}/`)));
      const bad = a.d.route.order.filter((t) => !ok.includes(t));
      if (bad.length) todo.push(`выбери поставщиков ${a.d.id} кнопкой «Поставщики»: ${bad.join(', ')} у неё нет`);
      const route = ok.length ? { order: ok, fallbacks: a.d.route.fallbacks } : null;
      routes.set(a.d.id, { route, fields: route ? routeFieldsOf(eps, route, currency) : null });
      if (route) lines.push(`поставщики ${a.d.id}: ${route.order.join(', ')}${route.fallbacks ? ', потом любые' : ''}`);
    }
    if (job.state !== 'running') return null;
    const merge = (have: readonly ProviderModel[]): ProviderModel[] => {
      const out = have.map((m) => ({ ...m }));
      let added = 0;
      for (const a of asks) {
        const at = out.findIndex((m) => m.id === a.d.id);
        if (at < 0 && (out.length >= PROVIDER_MODELS_MAX || added >= AI_NEW_MODELS_MAX)) continue;
        const next = overlayAi(at >= 0 ? out[at] : autoModel(a.d.id, a.inList, service, dev, currency), a.d, routes.get(a.d.id));
        if (at >= 0) out[at] = next;
        else {
          out.push(next);
          added++;
        }
      }
      return out;
    };
    if (asks.length) lines.push(`модели: ${asks.map((a) => a.d.id).join(', ')}`);

    // the request settings it gave: checked as the person's own
    let body: Record<string, unknown> | undefined;
    let headers: Record<string, string> | undefined;
    if (r.extra_body)
      try {
        body = bodyOf(r.extra_body);
      } catch (e) {
        lines.push(`свои параметры тела не приняты: ${(e as Error).message}`);
      }
    if (r.extra_headers)
      try {
        headers = headersOf(r.extra_headers);
      } catch (e) {
        lines.push(`свои заголовки не приняты: ${(e as Error).message}`);
      }
    const bridgeLine = format ? formatLine(format, service?.id ?? null) : null;
    if (bridgeLine) lines.push(bridgeLine);
    if ((r.sticky_header || r.sticky_body_field) && !service?.sticky && r.sticky === null) todo.push('включи «Держать сессию у одного поставщика»: сервис держит разговор по своему ключу');
    const now = this.now().toISOString();
    const mark = (before: Omit<Provider, 'pending'> | null): ProviderPending => ({ at: now, lines: [...lines], ...(todo.length ? { todo: [...todo] } : {}), before });
    const notes = (have: readonly string[]) => [...new Set([...have, ...r.notes])].slice(0, 20);
    // a service no list knows: its description is learned once a check of a model confirms it (`learn`)
    if (!service) this.drafts.set(pid, r);

    if (target) {
      if (job.key) {
        try {
          await this.keys.set(target.id, job.key);
        } catch (e) {
          throw new ProviderRefusal(500, `ключ не сохранён в диспетчере учётных данных Windows: ${(e as Error).message}`);
        }
        lines.push('ключ заменён — «Вернуть как было» прежний ключ не вернёт');
      }
      if (!checked) this.catalogs.delete(target.id);
      if (job.key || base !== target.base_url || (service?.id ?? null) !== target.service) {
        this.invalidateUsage(target.id);
      }
      const next = this.mutate(target.id, (x) => {
        const models = merge(x.models);
        const { pending: was, error: lastError, ...rest } = x;
        const out: Provider = {
          ...rest,
          base_url: base,
          service: service?.id ?? (base === x.base_url ? x.service : null),
          format,
          ...(job.key ? { key_hint: keyHint(job.key) } : {}),
          sticky: service?.sticky?.required ? true : (r.sticky ?? x.sticky),
          strict: r.strict ?? x.strict,
          body: body ?? x.body,
          headers: headers ?? x.headers,
          models,
          missing: missingOf(models, listed),
          // its notes as the network rewrote them (T-182: short, at most 3); the known service's own stay first
          notes: [...new Set([...(service?.notes ?? []), ...r.notes])].slice(0, 20),
          checked_at: checked ? now : x.checked_at,
          ...(!checked && lastError ? { error: lastError } : {}),
          pending: mark(was ? was.before : x),
        };
        return out;
      });
      this.o.log(`нейросеть настроила провайдера «${next.name}»: ${next.models.length} моделей, ${format ? PROVIDER_FORMAT_LABEL[format] : 'формат не узнан'}`);
      return { provider: next, lines: [...todo, ...lines] };
    }

    const models = merge([]);
    const draft: Provider = {
      ...shell(),
      key_hint: job.key ? keyHint(job.key) : null,
      sticky: service?.sticky?.required ? true : (r.sticky ?? !!service?.sticky),
      strict: r.strict ?? !!service?.strict,
      body: body ?? {},
      headers: headers ?? {},
      models,
      missing: missingOf(models, listed),
      notes: notes(service?.notes ?? []),
      checked_at: checked ? now : null,
      pending: mark(null),
    };
    if (job.key)
      try {
        await this.keys.set(pid, job.key);
      } catch (e) {
        throw new ProviderRefusal(500, `ключ не сохранён в диспетчере учётных данных Windows: ${(e as Error).message}`);
      }
    const forget = async (refusal: ProviderRefusal | null) => {
      this.catalogs.delete(pid);
      this.drafts.delete(pid);
      if (job.key) await this.keys.delete(pid).catch(() => undefined);
      if (refusal) throw refusal;
      return null;
    };
    if (job.state !== 'running') return forget(null);
    const list = readProviders(this.o.settingsFile);
    if (list.length >= PROVIDERS_MAX) return forget(new ProviderRefusal(409, `провайдеров уже ${PROVIDERS_MAX} → удали ненужный и поясни ещё раз`));
    try {
      writeProviders(this.o.settingsFile, [...list, draft]);
    } catch (e) {
      return forget(new ProviderRefusal(500, `настройки не сохранены: ${(e as Error).message}`));
    }
    if (!checked) this.catalogs.delete(pid);
    this.o.log(`нейросеть подключила провайдера «${draft.name}»: ${format ? PROVIDER_FORMAT_LABEL[format] : 'формат не узнан'}, ${base}`);
    return { provider: draft, lines: [...todo, ...lines] };
  }

  /**
   * «Сохранить» (`keep`) — the network's settings stay, the mark goes; «Вернуть как было» — the provider before it (one
   * it made — removed, with its key). A profile on a model the old one lacks keeps it back (409).
   */
  async settlePending(id: string, body: unknown): Promise<ProvidersResponse> {
    const b = obj(body);
    if (!b || typeof b.keep !== 'boolean') throw new ProviderRefusal(400, 'keep — true или false');
    const p = this.get(id);
    if (!p.pending) return this.list();
    if (b.keep) {
      this.mutate(id, (x) => {
        const { pending: _kept, ...rest } = x;
        return rest;
      });
      this.o.log(`провайдер «${p.name}»: настройка нейросети сохранена`);
      return this.list();
    }
    const before = p.pending.before;
    if (!before) return this.remove(id);
    const gone = p.models.filter((m) => !before.models.some((x) => x.id === m.id)).map((m) => m.id);
    const on = this.profilesOn(id).find((x) => gone.includes(x.model));
    if (on) throw new ProviderRefusal(409, `на модели ${on.model} профиль «${on.name}» → сначала смени в нём модель`);
    // the keys & pool config stay as the person currently has them
    this.mutate(id, (x) => ({
      ...before,
      id: x.id,
      key_hint: x.key_hint,
      ...(x.keys ? { keys: x.keys } : {}),
      ...(x.pool ? { pool: x.pool } : {}),
    }));
    this.catalogs.delete(id);
    this.invalidateUsage(id);
    this.drafts.delete(id);
    this.o.log(`провайдер «${p.name}»: настройка нейросети отменена`);
    return this.list();
  }

  // ---------- sessions ----------

  /**
   * The variables of a session on profile `p` (null — the profile has no provider), or why it cannot go there.
   * `session` — the QED session's id: the key of «держать у одного поставщика».
   */
  /**
   * A profile by its id: the person's own (`profiles` of the settings), else a model of a provider chosen in the chat
   * without one (T-141, `providerModelProfileId`); null — neither.
   */
  findProfile(id: string): ModelProfile | null {
    return readProfiles(this.o.settingsFile).find((x) => x.id === id) ?? providerModelProfiles(this.read()).find((x) => x.id === id) ?? null;
  }

  /** the translator of the server for sessions on the OpenAI formats (T-139, `bridgeBase`): the app sets it; null — not listening yet */
  private bridge: (() => string | null) | null = null;

  useBridge(f: () => string | null): void {
    this.bridge = f;
  }

  launchFor(
    p: Pick<ModelProfile, 'provider' | 'model' | 'name' | 'level'>,
    session: string,
    opts?: { strictEffort?: boolean },
  ): ProviderLaunch | { problem: string } | null {
    return launchForProfile(p, session, {
      settingsFile: this.o.settingsFile,
      env: this.env,
      keyCommand: this.o.keyCommand,
      bridge: this.bridge?.() ?? null,
      strictEffort: opts?.strictEffort,
    });
  }

  /** Stops the documentation runs (the server's shutdown). */
  shutdown(): void {
    for (const j of this.jobs.values()) j.run?.stop();
    for (const j of this.aiJobs.values()) j.run?.stop();
  }
}

function aiView(j: AiJob): AiSetup {
  return { id: j.id, text: j.text, state: j.state, started: j.started, ...(j.finished ? { finished: j.finished } : {}), lines: [...j.lines], provider: j.provider };
}

type RouteFields = Partial<Pick<ProviderModel, 'context' | 'output' | 'price'>>;

/** The suppliers the network chose for a model, checked (`fields` — theirs; null — not read). */
interface AiRoute {
  route: ProviderRoute | null;
  fields: RouteFields | null;
}

/**
 * The fields of a model on the chosen suppliers: the window and the output — the least of theirs (a session must fit any
 * of them), the prices — of the first one (dollars; a provider in another currency keeps its own). None chosen — null.
 */
function routeFieldsOf(list: ProviderEndpointsResponse, r: ProviderRoute, currency: PriceCurrency): RouteFields | null {
  const of = (t: string) => list.endpoints.filter((e) => e.tag === t || e.tag.startsWith(`${t}/`));
  const chosen = [...new Set(r.order.flatMap(of))];
  if (!chosen.length) return null;
  const least = (xs: Array<number | null>) => {
    const known = xs.filter((x): x is number => x != null);
    return known.length ? Math.min(...known) : undefined;
  };
  const first = chosen[0];
  const out: RouteFields = {};
  const context = least(chosen.map((e) => e.context));
  const output = least(chosen.map((e) => e.output));
  if (context !== undefined) out.context = context;
  if (output !== undefined) out.output = output;
  if (currency === 'USD' && (first.price.input != null || first.price.output != null)) out.price = { ...first.price };
  return out;
}

/**
 * The address and the format of the network's answer: the Anthropic one when it has it (without `/v1` or `/v1/messages`
 * at the end — Claude Code appends `/v1/messages`), else the OpenAI root; neither — null.
 */
/** The same server: scheme, host and port of both addresses (`https://api.x.com/v1` and `https://api.x.com/anthropic` are one). */
export function sameServer(a: string, b: string): boolean {
  try {
    const x = new URL(a);
    const y = new URL(b);
    return x.protocol === y.protocol && x.host.toLowerCase() === y.host.toLowerCase();
  } catch {
    return false;
  }
}

/** True iff the user's own text explicitly names the host (and port, when non-default) of `baseUrl` (T-279 H6). */
export function hostNamedByUser(text: string, baseUrl: string): boolean {
  let u: URL;
  try {
    u = new URL(baseUrl);
  } catch {
    return false;
  }
  for (const m of text.matchAll(/https?:\/\/[^\s"'<>)\]]+/gi)) {
    if (sameServer(m[0].replace(/[.,;:!?]+$/, ''), baseUrl)) return true;
  }
  const target = (u.port ? u.host : u.hostname).toLowerCase();
  if (!target) return false;
  const esc = target.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?:^|[^a-z0-9.-])${esc}(?:$|[^a-z0-9.:-])`).test(text.toLowerCase());
}

function baseOf(r: DocsResult): { base: string; format: ProviderFormat } | null {
  const fmt = r.format && r.format !== 'none' ? r.format : null;
  const pick = (u: string | null) => {
    if (!u) return null;
    const n = normalizeUrl(u);
    return typeof n === 'string' ? n : null;
  };
  const a = pick(r.anthropic_base_url)?.replace(/\/v1(?:\/messages)?$/i, '') ?? null;
  const o = pick(r.openai_base_url);
  if (fmt === 'anthropic' && a) return { base: a, format: 'anthropic' };
  if (fmt && fmt !== 'anthropic' && o) return { base: o, format: fmt };
  if (a) return { base: a, format: 'anthropic' };
  if (o) return { base: o, format: fmt && fmt !== 'anthropic' ? fmt : 'openai-chat' };
  return null;
}

/** Models of the list an id is close to: the same but the case, or the same after a `vendor/` prefix on either side. */
function nearModels(list: readonly ListedModel[], id: string): ListedModel[] {
  const want = id.toLowerCase();
  const same = list.filter((m) => m.id.toLowerCase() === want);
  if (same.length) return same;
  return list.filter((m) => {
    const x = m.id.toLowerCase();
    return x.endsWith(`/${want}`) || want.endsWith(`/${x}`);
  });
}

/** A provider with nothing yet: what a new one of «Пояснить нейронке» starts from. */
function emptyProvider(id: string, name: string): Provider {
  return { id, name, base_url: '', service: null, format: null, key_hint: null, currency: 'USD', proxy: false, sticky: false, strict: false, body: {}, headers: {}, models: [], missing: [], notes: [], checked_at: null };
}

/**
 * The network's model over `cur` (T-143): the empty fields as the documentation fills them, its default level when the
 * model has it (the person may have named it), the suppliers it chose with their window and prices; never a hand-set one.
 */
function overlayAi(cur: ProviderModel, d: DocsModel, route: AiRoute | undefined): ProviderModel {
  const out = fillDocs(cur, d);
  if (!out.edited.includes('default_level') && d.default_level && out.levels.includes(d.default_level) && out.default_level !== d.default_level) {
    out.default_level = d.default_level;
    out.sources.default_level = 'docs';
  }
  if (route) {
    if (route.route) out.route = route.route;
    else delete out.route;
    if (route.fields)
      for (const f of ROUTE_FIELDS) {
        if (out.edited.includes(f) || route.fields[f] === undefined) continue;
        (out as unknown as Record<string, unknown>)[f] = route.fields[f];
        out.sources[f] = 'list';
      }
  }
  return out;
}

function view(j: Job): DocsJob {
  return { provider: j.provider, state: j.state, started: j.started, ...(j.finished ? { finished: j.finished } : {}), lines: [...j.lines] };
}

/** The documentation's model over `cur`: empty fields only, never a hand-set one, each marked `docs`. */
function fillDocs(cur: ProviderModel, d: DocsResult['models'][number]): ProviderModel {
  const out: ProviderModel = { ...cur, sources: { ...cur.sources }, price: { ...cur.price } };
  const free = (f: ModelField) => !cur.edited.includes(f);
  if (free('name') && out.name === out.id && d.name && d.name !== d.id) {
    out.name = d.name;
    out.sources.name = 'docs';
  }
  if (free('context') && out.context == null && d.context != null) {
    out.context = d.context;
    out.sources.context = 'docs';
  }
  if (free('output') && out.output == null && d.output != null) {
    out.output = d.output;
    out.sources.output = 'docs';
  }
  if (free('price') && d.price && (out.price.input == null || out.price.output == null)) {
    const p = d.price;
    out.price = { input: out.price.input ?? p.input, output: out.price.output ?? p.output, cache_read: out.price.cache_read ?? p.cache_read, cache_write: out.price.cache_write ?? p.cache_write };
    if (out.price.input != null || out.price.output != null) out.sources.price = 'docs';
  }
  if (free('levels') && !out.levels.length && d.levels.length) {
    out.levels = [...d.levels];
    out.sources.levels = 'docs';
    if (free('default_level')) {
      out.default_level = d.default_level ?? defaultLevelOf(out.levels);
      out.sources.default_level = 'docs';
    }
  }
  // levels set by hand, the service gave none: the documentation's become the ones the form offers (T-146)
  if (!free('levels') && !out.found_levels?.length && d.levels.length) out.found_levels = [...d.levels];
  return out;
}

/** What a model's check found, a line each. */
export function checkLines(c: import('../../shared/api.js').ModelCheck): string[] {
  if (!c.ok) return [`модель не отвечает: ${c.error ?? 'без причины'}`];
  const out = ['модель отвечает'];
  for (const l of c.levels) out.push(`${THINK_LEVEL_LABEL[l.level]}: ${l.ok ? 'отвечает' : `не принят — ${l.error ?? 'без причины'}`}`);
  if (c.cache) out.push(c.cache.read > 0 ? `кэш работает: ${Math.round((c.cache.read / Math.max(1, c.cache.total)) * 100)} % входа второго запроса из кэша` : 'кэш не сработал: второй такой же запрос пошёл полным входом');
  else out.push('кэш не проверен: длинный запрос не прошёл');
  return out;
}
