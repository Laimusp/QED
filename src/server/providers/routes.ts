/**
 * HTTP of the model providers (T-134, SPEC §«HTTP/WS API» «Провайдеры моделей»; the routes — api.ts `ROUTES.providers`).
 * No project needed: the providers are the person's, one set for every project. The board on the PC and the devices
 * alike, as the voice input and the other models: the key comes from the person's own device and never goes back.
 */
import { ROUTES } from '../../shared/api.js';
import { HttpError } from '../app.js';
import { PROVIDER_ID_RE } from './store.js';
import { ProviderRefusal, type ProvidersService } from './service.js';

export interface ProvidersRequest {
  method: string;
  /** the path without the query */
  path: string;
  query: URLSearchParams;
  body?: unknown;
}

/** true — one of these routes (http.ts reads the body and calls `providersRoute`). */
export function isProvidersPath(p: string): boolean {
  return p === ROUTES.providers || p.startsWith(`${ROUTES.providers}/`);
}

export async function providersRoute(s: ProvidersService, r: ProvidersRequest): Promise<{ status: number; body: unknown }> {
  try {
    return await route(s, r);
  } catch (e) {
    if (e instanceof ProviderRefusal) throw new HttpError(e.status, { error: e.message });
    throw e;
  }
}

const only = (allowed: string) => new HttpError(405, { error: `только ${allowed}` });

async function route(s: ProvidersService, { method, path: p, query, body }: ProvidersRequest): Promise<{ status: number; body: unknown }> {
  if (p === ROUTES.providers) {
    if (method === 'GET') return { status: 200, body: s.list() };
    if (method === 'POST') return { status: 200, body: await s.connect(body) };
    throw only('GET или POST');
  }
  // «Пояснить нейронке» (T-143): before the provider's own routes — `ai` would read as a provider's id
  if (p === `${ROUTES.providers}/ai`) {
    if (method === 'GET') return { status: 200, body: s.aiSetups() };
    if (method === 'POST') return { status: 202, body: s.startAi(body) };
    throw only('GET или POST');
  }
  const ai = /^\/api\/providers\/ai\/([a-z0-9]{1,40})$/.exec(p);
  if (ai) {
    if (method === 'DELETE') return { status: 200, body: s.dropAi(ai[1]) };
    throw only('DELETE');
  }
  const m = /^\/api\/providers\/([^/]+)(?:\/(check|catalog|models|docs|endpoints|usage|pending|keys)(?:\/(check|reset|status))?)?$/.exec(p);
  if (!m || !PROVIDER_ID_RE.test(m[1])) throw new HttpError(404, { error: 'провайдера нет — его удалили, обнови окно настроек' });
  const id = m[1];
  const sub = m[2];
  const sub2 = m[3];
  if (sub2 && sub !== 'keys') throw new HttpError(404, { error: `маршрут ${method} ${p} не найден` });
  switch (sub) {
    case undefined:
      if (method === 'PATCH') return { status: 200, body: await s.patch(id, body) };
      if (method === 'DELETE') return { status: 200, body: await s.remove(id) };
      throw only('PATCH или DELETE');
    case 'check':
      if (method !== 'POST') throw only('POST');
      return { status: 200, body: await s.check(id, body) };
    case 'catalog':
      if (method !== 'GET') throw only('GET');
      return { status: 200, body: await s.catalog(id, query.get('refresh') === '1') };
    case 'models':
      if (method === 'POST') return { status: 200, body: await s.addModel(id, body) };
      if (method === 'PATCH') return { status: 200, body: await s.editModel(id, body) };
      if (method === 'DELETE') return { status: 200, body: s.removeModel(id, query.get('model') ?? '') };
      throw only('POST, PATCH или DELETE');
    case 'endpoints':
      if (method !== 'GET') throw only('GET');
      return { status: 200, body: await s.endpoints(id, query.get('model') ?? '', query.get('refresh') === '1') };
    case 'usage':
      if (method !== 'GET') throw only('GET');
      return { status: 200, body: await s.usage(id, query.get('refresh') === '1', query.get('key') || undefined) };
    case 'pending':
      if (method !== 'POST') throw only('POST');
      return { status: 200, body: await s.settlePending(id, body) };
    case 'docs':
      if (method === 'POST') return { status: 202, body: s.startDocs(id) };
      if (method === 'GET') return { status: 200, body: s.docsJob(id) };
      if (method === 'DELETE') return { status: 200, body: s.stopDocs(id) };
      throw only('POST, GET или DELETE');
    case 'keys':
      if (sub2 === 'check') {
        if (method !== 'POST') throw only('POST');
        return { status: 200, body: await s.checkKeys(id, body) };
      }
      if (sub2 === 'reset') {
        if (method !== 'POST') throw only('POST');
        return { status: 200, body: s.resetKeys(id, body) };
      }
      if (sub2 === 'status') {
        if (method !== 'GET') throw only('GET');
        return { status: 200, body: s.keysStatus(id) };
      }
      if (method === 'POST') return { status: 200, body: await s.addKeys(id, body) };
      if (method === 'PATCH') return { status: 200, body: await s.patchKeys(id, body) };
      if (method === 'DELETE') return { status: 200, body: await s.removeKey(id, query.get('key') ?? '') };
      throw only('POST, PATCH или DELETE');
  }
  throw new HttpError(404, { error: `маршрут ${method} ${p} не найден` });
}
