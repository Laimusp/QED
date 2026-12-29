/**
 * HTTP routes for official harness multi-account management and login wizards (T-418).
 *
 * Protected by `settingsRoute()` in `src/server/http.ts`: on a paired device (Mac Safari / phone),
 * mutating routes require the «Настройки» right (`canSettings`, D-2026-12-22-T341).
 */
import {
  ACCOUNT_ID_RE,
  ROUTES,
  isAccountAuthMethod,
  isAgentKind,
  type AccountImportLocalRequest,
  type AccountLoginCommitRequest,
  type AccountLoginResolveRequest,
  type AccountLoginStartRequest,
  type AccountLoginSubmitRequest,
  type AccountPatchRequest,
  type AccountPolicyPatchRequest,
  type AccountSwitchRequest,
  type AgentKind,
} from '../../shared/api.js';
import { HttpError } from '../app.js';
import { AccountRefusal, type AccountManager } from './service.js';

export interface AccountsRequest {
  method: string;
  path: string;
  query: URLSearchParams;
  body?: unknown;
  /** True when the request arrived via the remote paired-device listener (Mac Safari / phone). */
  device: boolean;
}

export function isAccountsPath(p: string): boolean {
  return p === ROUTES.accounts || p.startsWith(`${ROUTES.accounts}/`);
}

const asObj = (v: unknown): Record<string, unknown> =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};

export async function accountsRoute(mgr: AccountManager, r: AccountsRequest): Promise<{ status: number; body: unknown }> {
  try {
    return await dispatch(mgr, r);
  } catch (e) {
    if (e instanceof AccountRefusal) throw new HttpError(e.status, { error: e.message });
    if (e instanceof HttpError) throw e;
    throw new HttpError(400, { error: (e as Error).message });
  }
}

async function dispatch(mgr: AccountManager, r: AccountsRequest): Promise<{ status: number; body: unknown }> {
  const { method, path: p } = r;

  // GET /api/accounts
  if (p === ROUTES.accounts) {
    if (method !== 'GET') throw new HttpError(405, { error: 'только GET' });
    return { status: 200, body: await mgr.snapshot(r.device) };
  }

  const parts = p
    .slice(ROUTES.accounts.length + 1)
    .split('/')
    .map((s) => decodeURIComponent(s));
  const rawAgent = parts[0] ?? '';
  if (!isAgentKind(rawAgent)) {
    throw new HttpError(404, { error: `среды ${rawAgent || '(пусто)'} нет — есть claude, codex и antigravity` });
  }
  const agent: AgentKind = rawAgent;
  const sub = parts[1] ?? '';

  // POST /api/accounts/:agent/active
  if (parts.length === 2 && sub === 'active') {
    if (method !== 'POST') throw new HttpError(405, { error: 'только POST' });
    const b = asObj(r.body) as Partial<AccountSwitchRequest>;
    if (typeof b.id !== 'string' || !ACCOUNT_ID_RE.test(b.id)) {
      throw new HttpError(400, { error: 'укажите корректный идентификатор аккаунта (id)' });
    }
    return { status: 200, body: await mgr.switchActive(agent, b.id) };
  }

  // PATCH /api/accounts/:agent/policy
  if (parts.length === 2 && sub === 'policy') {
    if (method !== 'PATCH') throw new HttpError(405, { error: 'только PATCH' });
    const b = asObj(r.body) as Partial<AccountPolicyPatchRequest>;
    if (typeof b.auto_switch !== 'boolean') {
      throw new HttpError(400, { error: 'auto_switch должен быть true или false' });
    }
    return { status: 200, body: mgr.setPolicy(agent, b.auto_switch) };
  }

  // POST /api/accounts/:agent/import-local
  if (parts.length === 2 && sub === 'import-local') {
    if (method !== 'POST') throw new HttpError(405, { error: 'только POST' });
    const b = asObj(r.body) as Partial<AccountImportLocalRequest>;
    return {
      status: 200,
      body: await mgr.importLocal(agent, {
        ...(typeof b.label === 'string' ? { label: b.label } : {}),
        ...(typeof b.activate === 'boolean' ? { activate: b.activate } : {}),
      }),
    };
  }

  // POST|DELETE /api/accounts/:agent/login
  if (parts.length === 2 && sub === 'login') {
    if (method === 'POST') {
      const b = asObj(r.body) as Partial<AccountLoginStartRequest>;
      if (!isAccountAuthMethod(agent, b.method)) {
        throw new HttpError(400, { error: `неподдерживаемый способ входа для ${agent}` });
      }
      return {
        status: 200,
        body: await mgr.startLogin(agent, {
          method: b.method,
          ...(typeof b.label === 'string' ? { label: b.label } : {}),
          ...(typeof b.email === 'string' ? { email: b.email } : {}),
          ...(typeof b.sso === 'boolean' ? { sso: b.sso } : {}),
          ...(typeof b.secret === 'string' ? { secret: b.secret } : {}),
          ...(typeof b.activate === 'boolean' ? { activate: b.activate } : {}),
          ...(typeof b.reauth_id === 'string' && ACCOUNT_ID_RE.test(b.reauth_id) ? { reauth_id: b.reauth_id } : {}),
          ...(typeof b.incognito_hint === 'boolean' ? { incognito_hint: b.incognito_hint } : {}),
        }),
      };
    }
    if (method === 'DELETE') {
      return { status: 200, body: await mgr.cancelLogin(agent) };
    }
    throw new HttpError(405, { error: 'только POST или DELETE' });
  }

  // POST /api/accounts/:agent/login/submit
  if (parts.length === 3 && sub === 'login' && parts[2] === 'submit') {
    if (method !== 'POST') throw new HttpError(405, { error: 'только POST' });
    const b = asObj(r.body) as Partial<AccountLoginSubmitRequest>;
    return {
      status: 200,
      body: await mgr.submitLogin(agent, {
        ...(typeof b.code_or_url === 'string' ? { code_or_url: b.code_or_url } : {}),
        ...(typeof b.confirm_adc === 'boolean' ? { confirm_adc: b.confirm_adc } : {}),
      }),
    };
  }

  // POST /api/accounts/:agent/login/resolve
  if (parts.length === 3 && sub === 'login' && parts[2] === 'resolve') {
    if (method !== 'POST') throw new HttpError(405, { error: 'только POST' });
    const b = asObj(r.body) as Partial<AccountLoginResolveRequest>;
    if (b.action !== 'update' && b.action !== 'retry_incognito') {
      throw new HttpError(400, { error: 'action должен быть update или retry_incognito' });
    }
    return { status: 200, body: await mgr.resolveLogin(agent, { action: b.action }) };
  }

  // POST /api/accounts/:agent/login/commit
  if (parts.length === 3 && sub === 'login' && parts[2] === 'commit') {
    if (method !== 'POST') throw new HttpError(405, { error: 'только POST' });
    const b = asObj(r.body) as Partial<AccountLoginCommitRequest>;
    return {
      status: 200,
      body: {
        login: await mgr.commitLogin(agent, {
          ...(typeof b.label === 'string' ? { label: b.label } : {}),
          ...(typeof b.activate === 'boolean' ? { activate: b.activate } : {}),
        }),
        group: mgr.groupView(agent),
      },
    };
  }

  // POST /api/accounts/:agent/:id/refresh
  if (parts.length === 3 && ACCOUNT_ID_RE.test(sub) && parts[2] === 'refresh') {
    if (method !== 'POST') throw new HttpError(405, { error: 'только POST' });
    return { status: 200, body: await mgr.refreshAccount(agent, sub) };
  }

  // PATCH|DELETE /api/accounts/:agent/:id
  if (parts.length === 2 && ACCOUNT_ID_RE.test(sub)) {
    if (method === 'PATCH') {
      const b = asObj(r.body) as Partial<AccountPatchRequest>;
      return {
        status: 200,
        body: mgr.patchAccount(agent, sub, {
          ...(typeof b.label === 'string' ? { label: b.label } : {}),
          ...(typeof b.auto_eligible === 'boolean' ? { auto_eligible: b.auto_eligible } : {}),
          ...(typeof b.priority === 'number' ? { priority: b.priority } : {}),
        }),
      };
    }
    if (method === 'DELETE') {
      const keepHistory = r.query.get('keep_history') === '1';
      return { status: 200, body: await mgr.removeAccount(agent, sub, { keepHistory }) };
    }
    throw new HttpError(405, { error: 'только PATCH или DELETE' });
  }

  throw new HttpError(404, { error: `маршрут ${method} ${p} не найден` });
}
