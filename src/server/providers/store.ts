/**
 * The providers of `~/.qed/settings.json` (`providers`, T-134): read tolerantly — an entry or a field that is malformed
 * or hand-edited wrong is skipped or read as «not known», never stops the board or a session; written only by the
 * server, every other key of the file kept, atomically. The keys are not here (keys.ts).
 */
import {
  isPoolMode,
  isPriceCurrency,
  isProviderFormat,
  isThinkLevel,
  MODEL_FIELDS,
  PROVIDER_KEY_LABEL_MAX,
  PROVIDER_KEYS_MAX,
  PROVIDER_MODELS_MAX,
  PROVIDER_NAME_MAX,
  PROVIDER_ROUTE_MAX,
  PROVIDERS_MAX,
  ROUTE_TAG_RE,
  syncKeyHint,
  THINK_LEVELS,
  type FieldSource,
  type ModelCheck,
  type ModelField,
  type ModelPrice,
  type Provider,
  type ProviderKeyMeta,
  type ProviderModel,
  type ProviderPending,
  type ProviderPoolConfig,
  type ProviderRoute,
  type ThinkLevel,
} from '../../shared/api.js';
import { readSettingsRaw, readSettingsFile } from '../../shared/settings.js';
import { writeFileAtomic } from '../../shared/store.js';

export const PROVIDER_ID_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;
export const PROVIDER_KEY_ID_RE = /^[a-z0-9][a-z0-9-]{0,19}$/;
/** A model id as services give them: `deepseek/deepseek-v4.1-flash-1017`, `qwen3-max`, `doubao-seed-2.0-pro`, `cc/claude-opus-4-8`, `x:free`. */
export const PROVIDER_MODEL_RE = /^[A-Za-z0-9~][\w.:@/+~-]{0,159}$/;

const FIELD_SOURCES: readonly FieldSource[] = ['service', 'list', 'models.dev', 'docs', 'manual'];

const obj = (v: unknown): Record<string, unknown> | null => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null);
const str = (v: unknown, max = 500): string | null => (typeof v === 'string' && v.length <= max ? v : null);
const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null);
const int = (v: unknown): number | null => (typeof v === 'number' && Number.isInteger(v) && v > 0 && v <= 100_000_000 ? v : null);

/** Levels in the order of the scale, known ones only, no repeats. */
export function orderLevels(v: unknown): ThinkLevel[] {
  const set = new Set(Array.isArray(v) ? v.filter(isThinkLevel) : []);
  return THINK_LEVELS.filter((l) => set.has(l));
}

export function priceFromRaw(v: unknown): ModelPrice {
  const o = obj(v) ?? {};
  return { input: num(o.input), output: num(o.output), cache_read: num(o.cache_read), cache_write: num(o.cache_write) };
}

function checkFromRaw(v: unknown): ModelCheck | undefined {
  const o = obj(v);
  if (!o || typeof o.at !== 'string' || typeof o.ok !== 'boolean') return undefined;
  const levels = (Array.isArray(o.levels) ? o.levels : [])
    .map((x) => obj(x))
    .filter((x): x is Record<string, unknown> => !!x && isThinkLevel(x.level) && typeof x.ok === 'boolean')
    .map((x) => ({ level: x.level as ThinkLevel, ok: x.ok as boolean, ...(typeof x.error === 'string' ? { error: x.error.slice(0, 300) } : {}) }));
  const c = obj(o.cache);
  const cache = c && num(c.read) !== null && num(c.total) !== null ? { read: c.read as number, total: c.total as number } : undefined;
  return { at: o.at, ok: o.ok, ...(typeof o.error === 'string' ? { error: o.error.slice(0, 300) } : {}), levels, ...(cache ? { cache } : {}) };
}

/** A model's suppliers (T-141): known tags only, no repeats, at most `PROVIDER_ROUTE_MAX`; none left — no route. */
export function routeFromRaw(v: unknown): ProviderRoute | undefined {
  const o = obj(v);
  if (!o || !Array.isArray(o.order)) return undefined;
  const order = [...new Set(o.order.filter((t): t is string => typeof t === 'string' && ROUTE_TAG_RE.test(t)))].slice(0, PROVIDER_ROUTE_MAX);
  return order.length ? { order, fallbacks: o.fallbacks === true } : undefined;
}

export function modelFromRaw(v: unknown): ProviderModel | null {
  const o = obj(v);
  if (!o || typeof o.id !== 'string' || !PROVIDER_MODEL_RE.test(o.id)) return null;
  const levels = orderLevels(o.levels);
  const dflt = isThinkLevel(o.default_level) && levels.includes(o.default_level) ? o.default_level : null;
  const sources: Partial<Record<ModelField, FieldSource>> = {};
  for (const [k, s] of Object.entries(obj(o.sources) ?? {})) if ((MODEL_FIELDS as readonly string[]).includes(k) && (FIELD_SOURCES as readonly string[]).includes(s as string)) sources[k as ModelField] = s as FieldSource;
  const edited = (Array.isArray(o.edited) ? o.edited : []).filter((f): f is ModelField => (MODEL_FIELDS as readonly string[]).includes(f as string));
  const check = checkFromRaw(o.check);
  const route = routeFromRaw(o.route);
  // the service's levels are kept only beside levels set by hand (T-146): otherwise `levels` are they
  const found = edited.includes('levels') && Array.isArray(o.found_levels) ? orderLevels(o.found_levels) : null;
  return {
    id: o.id,
    name: (str(o.name, 120) ?? '').trim() || o.id,
    context: int(o.context),
    output: int(o.output),
    price: priceFromRaw(o.price),
    levels,
    default_level: dflt,
    ...(found ? { found_levels: found } : {}),
    sources,
    edited: [...new Set(edited)],
    ...(check ? { check } : {}),
    ...(route ? { route } : {}),
  };
}

function stringMap(v: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, x] of Object.entries(obj(v) ?? {})) if (/^[A-Za-z0-9-]{1,100}$/.test(k) && typeof x === 'string' && x.length <= 2000) out[k] = x;
  return out;
}

function keyMetaFromRaw(v: unknown): ProviderKeyMeta | null {
  const o = obj(v);
  if (!o || typeof o.id !== 'string' || !PROVIDER_KEY_ID_RE.test(o.id)) return null;
  const hint = str(o.hint, 40);
  if (!hint) return null;
  const label = (str(o.label, PROVIDER_KEY_LABEL_MAX) ?? '').trim();
  const added_at = str(o.added_at, 40) ?? '';
  return {
    id: o.id,
    label,
    hint,
    enabled: o.enabled !== false,
    added_at,
    ...(o.legacy === true ? { legacy: true as const } : {}),
  };
}

function poolConfigFromRaw(v: unknown): ProviderPoolConfig | undefined {
  const o = obj(v);
  if (!o) return undefined;
  const mode = isPoolMode(o.mode) ? o.mode : 'failover';
  const mins = typeof o.cooldown_minutes === 'number' && Number.isInteger(o.cooldown_minutes) && o.cooldown_minutes >= 1 && o.cooldown_minutes <= 1440 ? o.cooldown_minutes : null;
  return {
    mode,
    return_to_primary: o.return_to_primary === true,
    fallback_on_error: o.fallback_on_error !== false,
    ...(mins !== null ? { cooldown_minutes: mins } : {}),
  };
}

export function providerFromRaw(v: unknown): Provider | null {
  const o = obj(v);
  if (!o || typeof o.id !== 'string' || !PROVIDER_ID_RE.test(o.id)) return null;
  const base = str(o.base_url, 500);
  if (!base || !/^https?:\/\/[^\s]+$/i.test(base)) return null;
  const models: ProviderModel[] = [];
  const seen = new Set<string>();
  for (const m of Array.isArray(o.models) ? o.models : []) {
    const pm = modelFromRaw(m);
    if (!pm || seen.has(pm.id) || models.length >= PROVIDER_MODELS_MAX) continue;
    seen.add(pm.id);
    models.push(pm);
  }
  const keys: ProviderKeyMeta[] = [];
  const seenKeys = new Set<string>();
  if (Array.isArray(o.keys)) {
    for (const k of o.keys) {
      const km = keyMetaFromRaw(k);
      if (!km || seenKeys.has(km.id) || keys.length >= PROVIDER_KEYS_MAX) continue;
      seenKeys.add(km.id);
      keys.push(km);
    }
  }
  const pool = poolConfigFromRaw(o.pool);
  const lines = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string' && x.length <= 300).slice(0, 30) : []);
  const pending = pendingFromRaw(o.pending, lines);
  const hasExplicitKeys = Array.isArray(o.keys);
  return {
    id: o.id,
    name: (str(o.name, PROVIDER_NAME_MAX) ?? '').trim() || hostOf(base),
    base_url: base,
    service: str(o.service, 100),
    format: isProviderFormat(o.format) ? o.format : null,
    key_hint: hasExplicitKeys ? syncKeyHint(keys) : str(o.key_hint, 40),
    ...(hasExplicitKeys ? { keys } : {}),
    ...(pool ? { pool } : {}),
    currency: isPriceCurrency(o.currency) ? o.currency : 'USD',
    proxy: o.proxy === true,
    sticky: o.sticky === true,
    strict: o.strict === true,
    body: obj(o.body) ?? {},
    headers: stringMap(o.headers),
    models,
    missing: lines(o.missing),
    notes: lines(o.notes),
    checked_at: str(o.checked_at, 40),
    ...(typeof o.error === 'string' && o.error ? { error: o.error.slice(0, 300) } : {}),
    ...(pending ? { pending } : {}),
  };
}

/**
 * «Пояснить нейронке» not kept yet (T-143): the time, the lines, the provider before it (read as any provider, without a
 * mark of its own; one that does not read — the mark goes: «Вернуть как было» would have nothing to put back).
 */
function pendingFromRaw(v: unknown, lines: (v: unknown) => string[]): ProviderPending | undefined {
  const o = obj(v);
  if (!o || typeof o.at !== 'string' || o.at.length > 40) return undefined;
  const todo = lines(o.todo);
  const head = { at: o.at, lines: lines(o.lines), ...(todo.length ? { todo } : {}) };
  if (o.before === null) return { ...head, before: null };
  const before = providerFromRaw(o.before);
  if (!before) return undefined;
  const { pending: _nested, ...flat } = before;
  return { ...head, before: flat };
}

export function hostOf(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./, '');
  } catch {
    return url;
  }
}

export function providersFromRaw(raw: Record<string, unknown>): Provider[] {
  const out: Provider[] = [];
  const seen = new Set<string>();
  for (const e of Array.isArray(raw.providers) ? raw.providers : []) {
    if (out.length >= PROVIDERS_MAX) break;
    const p = providerFromRaw(e);
    if (!p || seen.has(p.id)) continue;
    seen.add(p.id);
    out.push(p);
  }
  return out;
}

export function readProviders(file: string): Provider[] {
  return providersFromRaw(readSettingsRaw(file));
}

/** Every other key of the file is kept, the write is atomic; an empty list removes the key. */
export function writeProviders(file: string, list: readonly Provider[]): void {
  const raw = readSettingsFile(file);
  if (list.length) raw.providers = list;
  else delete raw.providers;
  writeFileAtomic(file, JSON.stringify(raw, null, 2) + '\n');
}
