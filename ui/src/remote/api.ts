/**
 * REST of the access from other devices (T-034): the routes of ROUTES under «access from other devices», the same error
 * format as ui/src/api.ts (an ApiError with the server's words and lines; status 0 — the server could not be reached).
 * Kept apart from ui/src/api.ts on purpose: that file belongs to the transport.
 */
import {
  DNS_PROVIDERS,
  ROUTES,
  type AgentCheckResponse,
  type AgentOs,
  type AgentSetupRequest,
  type AgentSetupResponse,
  type DeviceAgentInfo,
  type DevicePermissions,
  type DnsKeyRequest,
  type DnsProviderId,
  type ErrorResponse,
  type MeResponse,
  type PairClaimRequest,
  type PairClaimResponse,
  type PairDecision,
  type PairStatusResponse,
  type PushKeyResponse,
  type PushSubscriptionJson,
  type RemoteStatus,
} from '@shared/api';
import { ApiError } from '../api';

async function call<T>(method: string, path: string, body?: unknown): Promise<T> {
  let res: Response;
  try {
    // globalThis at call time: the device's fetch guard (access.ts) and the tests replace it
    res = await globalThis.fetch(path, {
      method,
      headers: body === undefined ? {} : { 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch (e) {
    throw new ApiError(0, `сервер недоступен (${(e as Error).message})`);
  }
  const text = await res.text().catch(() => '');
  let data: unknown = null;
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = { error: text.slice(0, 200) };
    }
  }
  if (!res.ok) {
    const d = (data ?? {}) as { error?: unknown; details?: unknown; messages?: unknown };
    const lines = (Array.isArray(d.messages) && d.messages.length ? d.messages : Array.isArray(d.details) ? d.details : []).map(String);
    throw new ApiError(res.status, (typeof d.error === 'string' && d.error) || (lines[0] ?? `HTTP ${res.status}`), lines, data);
  }
  return data as T;
}

/** The machine reason of a refusal: 'unpaired', 'pc-only', 'too-many'…; undefined — none or not an answer of the server. */
export function errorCode(e: unknown): ErrorResponse['code'] | undefined {
  if (!(e instanceof ApiError) || !e.body || typeof e.body !== 'object') return undefined;
  const code = (e.body as { code?: unknown }).code;
  return typeof code === 'string' ? (code as ErrorResponse['code']) : undefined;
}

/** The refusal as one line for a row: the server's lines when it gave several, else its message. */
export function errorText(e: unknown): string {
  if (e instanceof ApiError) return e.lines.length > 1 ? e.lines.join('\n') : e.message;
  return String((e as Error)?.message ?? e);
}

/** A device without access: 401 (the server says 'unpaired'; any 401 of a device means the same). */
export function isUnpaired(e: unknown): boolean {
  return e instanceof ApiError && e.status === 401;
}

/** The mini-agent of a device as the server tells it (T-314); null — none, or a shape this board does not know. */
export function asAgent(x: unknown): DeviceAgentInfo | null {
  if (!x || typeof x !== 'object') return null;
  const a = x as Record<string, unknown>;
  return {
    online: a.online === true,
    os: typeof a.os === 'string' ? a.os : '',
    host: typeof a.host === 'string' ? a.host : '',
    version: typeof a.version === 'number' ? a.version : 0,
    added: typeof a.added === 'string' ? a.added : '',
    last_seen: typeof a.last_seen === 'string' ? a.last_seen : null,
  };
}

/** GET /api/me answered something of its shape; anything else — not a server that knows devices. */
export function asMe(x: unknown): MeResponse | null {
  if (!x || typeof x !== 'object') return null;
  const m = x as { where?: unknown; remote_url?: unknown; device?: unknown };
  if (m.where === 'pc') return { where: 'pc', remote_url: typeof m.remote_url === 'string' ? m.remote_url : null };
  if (m.where === 'device' && m.device && typeof m.device === 'object') {
    const d = m.device as Record<string, unknown>;
    const p = d.permissions as Partial<DevicePermissions> | undefined;
    if (typeof d.id !== 'string' || typeof d.name !== 'string') return null;
    return {
      where: 'device',
      remote_url: typeof m.remote_url === 'string' ? m.remote_url : '',
      device: {
        id: d.id,
        name: d.name,
        added: typeof d.added === 'string' ? d.added : '',
        last_seen: typeof d.last_seen === 'string' ? d.last_seen : null,
        online: d.online === true,
        push: d.push === true,
        ...(p && { permissions: { board: p.board === true, files: p.files === true, commands: p.commands === true, settings: p.settings === true } }),
        agent: asAgent(d.agent),
      },
    };
  }
  return null;
}

/** Unknown registrars must be selected explicitly before replacing a stored key. */
export function asDnsProvider(dnsKey: boolean, v: unknown): DnsProviderId | null {
  if (!dnsKey) return null;
  return typeof v === 'string' && (DNS_PROVIDERS as readonly string[]).includes(v) ? (v as DnsProviderId) : null;
}

/** The section draws only an answer of this shape (a server of another version may answer something else). */
export function asRemoteStatus(x: unknown): RemoteStatus | null {
  if (!x || typeof x !== 'object') return null;
  const r = x as Partial<RemoteStatus>;
  if (typeof r.configured !== 'boolean' || !Array.isArray(r.checks) || !Array.isArray(r.devices) || !r.cert || typeof r.cert !== 'object') return null;
  return {
    configured: r.configured,
    url: typeof r.url === 'string' ? r.url : null,
    domain: typeof r.domain === 'string' ? r.domain : null,
    zone: typeof r.zone === 'string' ? r.zone : null,
    checks: r.checks,
    dns_key: r.dns_key === true,
    dns_provider: asDnsProvider(r.dns_key === true, r.dns_provider),
    cert: r.cert,
    caa: Array.isArray(r.caa) ? r.caa : [],
    devices: r.devices,
    pairing: r.pairing && typeof r.pairing === 'object' && typeof r.pairing.code === 'string' ? { ...r.pairing, requests: Array.isArray(r.pairing.requests) ? r.pairing.requests : [] } : null,
    mode: r.mode ?? (r.configured ? 'vps-ssh' : 'local'),
    manual_dns: r.manual_dns === true,
    dns_challenge: r.dns_challenge && typeof r.dns_challenge.name === 'string' && typeof r.dns_challenge.value === 'string' ? r.dns_challenge : null,
  };
}

async function status(method: string, path: string, body?: unknown): Promise<RemoteStatus> {
  const s = asRemoteStatus(await call<unknown>(method, path, body));
  if (!s) throw new ApiError(200, 'сервер ответил не тем, что ждёт доска → перезапусти QED.');
  return s;
}

export const remoteRest = {
  /** Who asks: the PC board, or which device (a device without access → 401 'unpaired'). */
  me: async (): Promise<MeResponse> => {
    const m = asMe(await call<unknown>('GET', ROUTES.me));
    if (!m) throw new ApiError(200, 'сервер ответил не тем, что ждёт доска');
    return m;
  },
  /** The device unpairs itself (its cookie stops working at once). */
  unpairSelf: () => call<unknown>('DELETE', ROUTES.me),

  // ---- the PC board ----
  status: () => status('GET', ROUTES.remote),
  setDnsKey: (key: string, provider: DnsProviderId) => status('PUT', ROUTES.remoteDnsKey, { key, provider } satisfies DnsKeyRequest),
  forgetDnsKey: () => status('DELETE', ROUTES.remoteDnsKey),
  renewCert: () => status('POST', ROUTES.remoteCert),
  checkNow: () => status('POST', ROUTES.remoteCheck),
  startPairing: () => status('POST', ROUTES.remotePairing),
  cancelPairing: () => status('DELETE', ROUTES.remotePairing),
  decide: (request: string, approve: boolean) => status('POST', ROUTES.remoteDecide, { request, approve } satisfies PairDecision),
  revoke: (id: string) => status('DELETE', `${ROUTES.remoteDevices}/${encodeURIComponent(id)}`),
  agentSetup: (id: string, os: AgentOs) => call<AgentSetupResponse>('POST', `${ROUTES.remoteDevices}/${encodeURIComponent(id)}/agent`, { os } satisfies AgentSetupRequest),
  agentCheck: (id: string) => call<AgentCheckResponse>('POST', `${ROUTES.remoteDevices}/${encodeURIComponent(id)}/agent/check`),
  agentRemove: (id: string) => status('DELETE', `${ROUTES.remoteDevices}/${encodeURIComponent(id)}/agent`),
  permissions: (id: string, patch: Partial<DevicePermissions>) => status('PATCH', `${ROUTES.remoteDevices}/${encodeURIComponent(id)}`, patch),

  // ---- the device ----
  claim: (code: string, name: string) => call<PairClaimResponse>('POST', ROUTES.pairClaim, { code, name } satisfies PairClaimRequest),
  pairStatus: (request: string) => call<PairStatusResponse>('GET', `${ROUTES.pairStatus}?request=${encodeURIComponent(request)}`),
  pushKey: () => call<PushKeyResponse>('GET', ROUTES.push),
  pushSave: (sub: PushSubscriptionJson) => call<unknown>('PUT', ROUTES.push, sub),
  pushDrop: () => call<unknown>('DELETE', ROUTES.push),
  meAgentSetup: (os: AgentOs) => call<AgentSetupResponse>('POST', ROUTES.meAgent, { os } satisfies AgentSetupRequest),
  meAgentCheck: () => call<AgentCheckResponse>('POST', `${ROUTES.meAgent}/check`),
  meAgentRemove: () => call<unknown>('DELETE', ROUTES.meAgent),
};
