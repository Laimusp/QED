/**
 * HTTP of the other models (T-072, SPEC §«HTTP/WS API»): `GET /api/helpers`, `PATCH /api/helpers/:id`, `POST /api/helpers/:id/connect`,
 * `POST|DELETE /api/helpers/codex/login`, `GET /api/helpers/limits[?refresh=1]`. No project needed: the models belong to
 * the person, not to a project. The board on the PC and the devices alike: reading, connecting, the model, the login —
 * from a device the login of Codex always goes by a code (`device: true`): the page of OpenAI in the browser answers to
 * the PC's own address, a phone cannot complete it.
 */
import { ROUTES, isHelperId, type HelperId, type HelperLoginRequest, type HelperPatchRequest, type HelpersResponse } from '../../shared/api.js';
import { HELPER_LABEL } from '../../shared/labels.js';
import { HttpError } from '../app.js';
import { HelperRefusal, type HelperRegistry } from './registry.js';

export interface HelpersRequest {
  method: string;
  /** the path of the request (`/api/helpers…`) */
  path: string;
  refresh: boolean;
  /** check login status of installed agents without flipping `enabled` (GET /api/helpers?check=1) */
  check?: boolean;
  /** the JSON body of PATCH / POST ({} when empty) */
  body?: unknown;
  /** the request came through the device listener */
  device: boolean;
}

/** true — the path is one of these routes (http.ts reads the body and calls `helpersRoute`). */
export function isHelpersPath(p: string): boolean {
  return p === ROUTES.helpers || p.startsWith(`${ROUTES.helpers}/`);
}

/** The answer of a route: status and JSON body; a refusal — HttpError with a Russian line. */
export async function helpersRoute(reg: HelperRegistry, r: HelpersRequest): Promise<{ status: number; body: unknown }> {
  try {
    return await route(reg, r);
  } catch (e) {
    if (e instanceof HelperRefusal) throw new HttpError(e.status, { error: e.message });
    throw e;
  }
}

const obj = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {});

async function route(reg: HelperRegistry, r: HelpersRequest): Promise<{ status: number; body: unknown }> {
  const { method, path: p } = r;
  if (p === ROUTES.helpers) {
    if (method !== 'GET') throw new HttpError(405, { error: 'только GET' });
    return { status: 200, body: { helpers: await reg.programs(r.check === true) } satisfies HelpersResponse };
  }
  if (p === ROUTES.helperLimits) {
    if (method !== 'GET') throw new HttpError(405, { error: 'только GET' });
    return { status: 200, body: await reg.limits(r.refresh) };
  }
  const rest = p.slice(ROUTES.helpers.length + 1).split('/');
  const id = decodeURIComponent(rest[0] ?? '');
  if (!isHelperId(id)) throw new HttpError(404, { error: `модели ${id || '(пусто)'} нет — есть codex, antigravity и claude` });
  const helper: HelperId = id;
  if (rest.length === 1) {
    if (method !== 'PATCH') throw new HttpError(405, { error: 'только PATCH' });
    if (r.body !== undefined && (typeof r.body !== 'object' || r.body === null || Array.isArray(r.body))) throw new HttpError(400, { error: 'тело должно быть JSON-объектом' });
    return { status: 200, body: await reg.patch(helper, obj(r.body) as HelperPatchRequest) };
  }
  if (rest.length === 2 && rest[1] === 'connect') {
    if (method !== 'POST') throw new HttpError(405, { error: 'только POST' });
    return { status: 200, body: await reg.connect(helper) };
  }
  if (rest.length === 2 && rest[1] === 'login') {
    if (helper !== 'codex') throw new HttpError(400, { error: `${HELPER_LABEL[helper]}: вход — только в самой программе (набери agy в терминале)` });
    if (method === 'POST') {
      const b = obj(r.body) as HelperLoginRequest;
      if (b.device !== undefined && typeof b.device !== 'boolean') throw new HttpError(400, { error: 'device — true или false' });
      return { status: 200, body: await reg.startLogin(r.device || b.device === true) };
    }
    if (method === 'DELETE') return { status: 200, body: await reg.cancelLogin() };
    throw new HttpError(405, { error: 'только POST или DELETE' });
  }
  throw new HttpError(404, { error: `маршрут ${method} ${p} не найден` });
}
