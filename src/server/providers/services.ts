/**
 * Known services (level 1, T-134): the built-in descriptions (known.ts) and the ones learned from a service's
 * documentation (level 3, docs.ts) once «Проверить» confirmed them — `~/.qed/services/<id>.json`, one file per service,
 * the same shape (`ServiceInfo`). A learned one is looked at first: it was checked on this machine.
 */
import fs from 'node:fs';
import path from 'node:path';
import { isPriceCurrency, isProviderFormat, type CatalogModel } from '../../shared/api.js';
import { qedHome } from '../../shared/settings.js';
import { writeFileAtomic } from '../../shared/store.js';
import { recognize, SERVICES } from './known.js';
import { modelFromRaw, orderLevels } from './store.js';
import type { CatalogKind, ServiceInfo } from './types.js';

const CATALOGS: readonly CatalogKind[] = ['openrouter', 'vercel', 'deepinfra', 'bothub', 'cloudru', 'huggingface', 'deepseek', 'opencode', 'models', 'none'];
const SERVICE_ID_RE = /^[a-z0-9][a-z0-9.-]{0,99}$/;

export function servicesDir(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(qedHome(env), 'services');
}

const obj = (v: unknown): Record<string, unknown> | null => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null);
const strs = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string' && x.length <= 300) : []);

/** A learned description as read back: tolerant, anything malformed → null. */
export function serviceFromRaw(v: unknown): ServiceInfo | null {
  const o = obj(v);
  if (!o || typeof o.id !== 'string' || !SERVICE_ID_RE.test(o.id) || typeof o.name !== 'string') return null;
  const hosts = strs(o.hosts).filter((h) => /^\.?[a-z0-9.-]+$/i.test(h));
  if (!hosts.length) return null;
  const format = o.format === 'none' || isProviderFormat(o.format) ? o.format : null;
  if (!format) return null;
  const levels = obj(o.levels);
  const map = obj(levels?.map);
  const sticky = obj(o.sticky);
  const models = (Array.isArray(o.models) ? o.models : [])
    .map(modelFromRaw)
    .filter((m): m is NonNullable<typeof m> => !!m)
    .map((m): CatalogModel => ({ id: m.id, name: m.name, context: m.context, output: m.output, price: m.price, levels: m.levels }));
  return {
    id: o.id,
    name: o.name.slice(0, 60),
    hosts,
    ...(strs(o.paths).length ? { paths: strs(o.paths) } : {}),
    format,
    ...(typeof o.base_url === 'string' && /^https?:\/\//.test(o.base_url) ? { base_url: o.base_url } : {}),
    ...(typeof o.openai_url === 'string' && /^https?:\/\//.test(o.openai_url) ? { openai_url: o.openai_url } : {}),
    ...(typeof o.responses_url === 'string' && /^https?:\/\//.test(o.responses_url) ? { responses_url: o.responses_url } : {}),
    currency: isPriceCurrency(o.currency) ? o.currency : 'USD',
    catalog: (CATALOGS as readonly string[]).includes(o.catalog as string) ? (o.catalog as CatalogKind) : 'models',
    ...(typeof o.catalog_url === 'string' && /^https?:\/\//.test(o.catalog_url) ? { catalog_url: o.catalog_url } : {}),
    ...(typeof o.key_url === 'string' && /^https?:\/\//.test(o.key_url) ? { key_url: o.key_url } : {}),
    ...(typeof o.usage_url === 'string' && /^https?:\/\//.test(o.usage_url) ? { usage_url: o.usage_url } : {}),
    ...(typeof o.endpoints_url === 'string' && /^https?:\/\//.test(o.endpoints_url) && o.endpoints_url.includes('{model}') ? { endpoints_url: o.endpoints_url } : {}),
    ...(typeof o.models_dev === 'string' ? { models_dev: o.models_dev } : {}),
    levels: { kind: 'effort', ...(map ? { map: map as NonNullable<ServiceInfo['levels']['map']> } : {}) },
    ...(orderLevels(o.default_levels).length ? { default_levels: orderLevels(o.default_levels) } : {}),
    ...(sticky
      ? {
          sticky: {
            ...(obj(sticky.body) ? { body: obj(sticky.body)! } : {}),
            ...(obj(sticky.headers) ? { headers: obj(sticky.headers) as Record<string, string> } : {}),
            ...(sticky.required === true ? { required: true } : {}),
          },
        }
      : {}),
    cache: o.cache === 'marks' || o.cache === 'none' ? o.cache : 'auto',
    ...(o.strict === true ? { strict: true } : {}),
    notes: strs(o.notes).slice(0, 20),
    ...(models.length ? { models } : {}),
  };
}

function sameOrigin(a: string | undefined, b: string | undefined): boolean {
  if (!a || !b) return false;
  try {
    const x = new URL(a);
    const y = new URL(b);
    return x.protocol === y.protocol && x.host.toLowerCase() === y.host.toLowerCase();
  } catch {
    return false;
  }
}

/**
 * Enriches a learned service with missing built-in same-origin endpoints (`responses_url`, `openai_url`, `catalog_url`)
 * when a previously learned host later gains built-in metadata (T-404). Matches strictly by URL/host — never by id alone
 * and never across different origins so keys are never redirected to another host.
 */
function enrichWithBuiltin(s: ServiceInfo): ServiceInfo {
  let builtin: ServiceInfo | null = null;
  for (const url of [s.base_url, s.openai_url, s.responses_url]) {
    if (!url) continue;
    builtin = recognize(url, []);
    if (builtin) break;
  }
  if (!builtin) {
    for (const h of s.hosts) {
      const host = h.replace(/^\./, '');
      if (!host) continue;
      builtin = recognize(`https://${host}`, []);
      if (builtin) break;
    }
  }
  if (!builtin) return s;
  const anchor = s.base_url ?? s.openai_url ?? s.responses_url;
  const sameHost = (url: string | undefined): url is string =>
    !!url && (anchor ? sameOrigin(anchor, url) : s.hosts.some((h) => sameOrigin(`https://${h.replace(/^\./, '')}`, url)));
  const patch: Partial<ServiceInfo> = {};
  if (!s.responses_url && sameHost(builtin.responses_url)) patch.responses_url = builtin.responses_url;
  if (!s.openai_url && sameHost(builtin.openai_url)) patch.openai_url = builtin.openai_url;
  if (!s.catalog_url && sameHost(builtin.catalog_url)) patch.catalog_url = builtin.catalog_url;
  return Object.keys(patch).length ? { ...s, ...patch } : s;
}

/** The learned descriptions of this machine. */
export function learnedServices(env: NodeJS.ProcessEnv = process.env): ServiceInfo[] {
  const dir = servicesDir(env);
  let names: string[] = [];
  try {
    names = fs.readdirSync(dir).filter((n) => n.endsWith('.json'));
  } catch {
    return [];
  }
  const out: ServiceInfo[] = [];
  for (const n of names) {
    try {
      const s = serviceFromRaw(JSON.parse(fs.readFileSync(path.join(dir, n), 'utf8')));
      if (s) out.push(enrichWithBuiltin(s));
    } catch {
      // a broken file is no description
    }
  }
  return out;
}

export function saveLearned(s: ServiceInfo, env: NodeJS.ProcessEnv = process.env): void {
  writeFileAtomic(path.join(servicesDir(env), `${s.id}.json`), JSON.stringify(s, null, 2) + '\n');
}

/** The known service of an id: a learned one first, then the built-in. */
export function serviceById(id: string | null, env: NodeJS.ProcessEnv = process.env): ServiceInfo | null {
  if (!id) return null;
  return learnedServices(env).find((s) => s.id === id) ?? SERVICES.find((s) => s.id === id) ?? null;
}

/** The known service of an address the person gave: a learned one first. */
export function serviceOfUrl(url: string, env: NodeJS.ProcessEnv = process.env): ServiceInfo | null {
  return recognize(url, learnedServices(env));
}
