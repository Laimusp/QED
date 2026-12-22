import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RemoteStatus } from '@shared/api';

vi.mock('../api', () => {
  class ApiError extends Error {
    constructor(
      public readonly status: number,
      message: string,
      public readonly lines: string[] = [],
      public readonly body: unknown = null,
    ) {
      super(message);
      this.name = 'ApiError';
    }
  }
  return { ApiError, ws: { close: vi.fn(), handlers: {} } };
});

import { ApiError } from '../api';
import { asDnsProvider, asMe, asRemoteStatus, errorCode, errorText, isUnpaired, remoteRest } from './api';

const status: RemoteStatus = {
  configured: true,
  url: 'https://qed.example.com',
  domain: 'qed.example.com',
  zone: 'example.com',
  checks: [{ kind: 'tunnel', state: 'ok', text: 'Канал до VPS работает', hint: '' }],
  dns_key: true,
  dns_provider: 'cloudflare',
  cert: { state: 'valid', not_after: '2027-01-21T10:00:00Z', renew_at: '2026-12-22T10:00:00Z', step: null, problem: null },
  caa: [],
  devices: [],
  pairing: null,
  mode: 'vps-ssh',
  manual_dns: false,
  dns_challenge: null,
};

type Call = { url: string; method: string; body: unknown; headers: Record<string, string> };
let calls: Call[] = [];
function answer(code: number, body?: unknown, raw?: string) {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init: RequestInit = {}) => {
      calls.push({ url, method: init.method ?? 'GET', body: init.body ? JSON.parse(String(init.body)) : undefined, headers: (init.headers ?? {}) as Record<string, string> });
      return new Response(raw ?? (body === undefined ? null : JSON.stringify(body)), { status: code });
    }),
  );
}

describe('REST of the access from other devices', () => {
  beforeEach(() => {
    calls = [];
  });
  afterEach(() => vi.unstubAllGlobals());

  it('routes, methods and bodies are the contract’s (ROUTES)', async () => {
    answer(200, status);
    await remoteRest.status();
    await remoteRest.setDnsKey('k3y', 'cloudflare');
    await remoteRest.forgetDnsKey();
    await remoteRest.renewCert();
    await remoteRest.checkNow();
    await remoteRest.startPairing();
    await remoteRest.cancelPairing();
    await remoteRest.decide('req-1', true);
    await remoteRest.revoke('dev/1');
    await remoteRest.permissions('dev/1', { files: true, settings: true });
    expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual([
      'GET /api/remote',
      'PUT /api/remote/dns-key',
      'DELETE /api/remote/dns-key',
      'POST /api/remote/cert',
      'POST /api/remote/check',
      'POST /api/remote/pairing',
      'DELETE /api/remote/pairing',
      'POST /api/remote/pairing/decide',
      'DELETE /api/remote/devices/dev%2F1',
      'PATCH /api/remote/devices/dev%2F1',
    ]);
    expect(calls[1].body).toEqual({ key: 'k3y', provider: 'cloudflare' });
    expect(calls[1].headers['content-type']).toBe('application/json');
    expect(calls[9].body).toEqual({ files: true, settings: true });
    expect(calls[7].body).toEqual({ request: 'req-1', approve: true });
    expect(calls[0].headers['content-type']).toBeUndefined();
  });

  it('the device’s routes', async () => {
    answer(200, { request: 'r', check: '4821' });
    expect(await remoteRest.claim('482913', 'iPhone · Safari')).toEqual({ request: 'r', check: '4821' });
    answer(200, { state: 'waiting' });
    expect(await remoteRest.pairStatus('a+b/c')).toEqual({ state: 'waiting' });
    answer(204);
    await remoteRest.pushSave({ endpoint: 'https://push.example/1', keys: { p256dh: 'p', auth: 'a' } });
    await remoteRest.pushDrop();
    await remoteRest.unpairSelf();
    expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual([
      'POST /api/pair/claim',
      'GET /api/pair/status?request=a%2Bb%2Fc',
      'PUT /api/push',
      'DELETE /api/push',
      'DELETE /api/me',
    ]);
    expect(calls[0].body).toEqual({ code: '482913', name: 'iPhone · Safari' });
  });

  it('a refusal keeps the server’s words, lines and machine code', async () => {
    answer(429, { error: 'слишком много неверных кодов — начни привязку на ПК заново', code: 'too-many' });
    const e = await remoteRest.claim('000000', 'x').catch((x: unknown) => x);
    expect(e).toBeInstanceOf(ApiError);
    expect((e as ApiError).status).toBe(429);
    expect((e as ApiError).message).toBe('слишком много неверных кодов — начни привязку на ПК заново');
    expect(errorCode(e)).toBe('too-many');

    answer(400, { error: 'ключ не подошёл', details: ['NameSilo: Invalid API Key', 'проверь ключ'] });
    const k = await remoteRest.setDnsKey('bad', 'namesilo').catch((x: unknown) => x);
    expect(errorText(k)).toBe('NameSilo: Invalid API Key\nпроверь ключ');

    answer(401, { error: 'устройство не привязано', code: 'unpaired' });
    const u = await remoteRest.me().catch((x: unknown) => x);
    expect(isUnpaired(u)).toBe(true);
    expect(errorCode(u)).toBe('unpaired');

    answer(502, undefined, '<html>Bad Gateway</html>');
    const h = await remoteRest.status().catch((x: unknown) => x);
    expect((h as ApiError).status).toBe(502);
    expect((h as ApiError).message).toBe('<html>Bad Gateway</html>');
    expect(errorCode(h)).toBeUndefined();

    answer(500);
    expect(((await remoteRest.checkNow().catch((x: unknown) => x)) as ApiError).message).toBe('HTTP 500');
  });

  it('no network — status 0 «сервер недоступен»', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => Promise.reject(new TypeError('Failed to fetch'))));
    const e = (await remoteRest.me().catch((x: unknown) => x)) as ApiError;
    expect(e.status).toBe(0);
    expect(e.message).toBe('сервер недоступен (Failed to fetch)');
    expect(isUnpaired(e)).toBe(false);
  });

  it('an answer of another shape is refused, not drawn', async () => {
    answer(200, { hello: 1 });
    expect(((await remoteRest.status().catch((x: unknown) => x)) as ApiError).message).toMatch(/не тем, что ждёт доска/);
    answer(200, { where: 'phone' });
    await expect(remoteRest.me()).rejects.toBeInstanceOf(ApiError);
  });
});

describe('answers read defensively', () => {
  it('/api/me: the PC, a device, nothing else', () => {
    expect(asMe({ where: 'pc', remote_url: 'https://qed.example.com' })).toEqual({ where: 'pc', remote_url: 'https://qed.example.com' });
    expect(asMe({ where: 'pc' })).toEqual({ where: 'pc', remote_url: null });
    expect(asMe({ where: 'device', remote_url: 'https://qed.example.com', device: { id: 'd1', name: 'iPhone · Safari', added: '2026-10-23T10:00:00Z', last_seen: null, online: true, push: true } })).toEqual({
      where: 'device',
      remote_url: 'https://qed.example.com',
      device: { id: 'd1', name: 'iPhone · Safari', added: '2026-10-23T10:00:00Z', last_seen: null, online: true, push: true, agent: null },
    });
    expect(
      asMe({
        where: 'device',
        remote_url: 'https://qed.example.com',
        device: {
          id: 'd2',
          name: 'Mac · Safari',
          added: '2026-12-22T10:00:00Z',
          last_seen: null,
          online: true,
          push: false,
          permissions: { board: true, files: false, commands: false, settings: true },
        },
      }),
    ).toEqual({
      where: 'device',
      remote_url: 'https://qed.example.com',
      device: {
        id: 'd2',
        name: 'Mac · Safari',
        added: '2026-12-22T10:00:00Z',
        last_seen: null,
        online: true,
        push: false,
        permissions: { board: true, files: false, commands: false, settings: true },
        agent: null,
      },
    });
    expect(
      asMe({
        where: 'device',
        remote_url: 'https://qed.example.com',
        device: {
          id: 'd3',
          name: 'Old',
          added: '2026-12-22T10:00:00Z',
          last_seen: null,
          online: true,
          push: false,
          permissions: { board: true, files: true, commands: false, settings: 'yes' },
        },
      }),
    ).toMatchObject({
      where: 'device',
      device: { permissions: { board: true, files: true, commands: false, settings: false } },
    });
    expect(asMe({ where: 'device', device: { id: 1 } })).toBe(null);
    expect(asMe(null)).toBe(null);
    expect(asMe('pc')).toBe(null);
  });
  it('/api/remote: missing optional parts get their empty values; a pairing without requests gets []', () => {
    const r = asRemoteStatus({ ...status, caa: undefined, mode: undefined, pairing: { code: '482913', url: 'u', expires_at: 'x', failures: 0 } });
    expect(r?.caa).toEqual([]);
    expect(r?.mode).toBe('vps-ssh');
    const dns_challenge = { name: '_acme-challenge.board.example.org', value: 'sample' };
    expect(asRemoteStatus({ ...status, manual_dns: true, dns_challenge })).toMatchObject({ manual_dns: true, dns_challenge });
    expect(r?.pairing?.requests).toEqual([]);
    expect(asRemoteStatus({ ...status, checks: null })).toBe(null);
    expect(asRemoteStatus({ configured: 'yes' })).toBe(null);
  });
  it('/api/remote: whose key — as the server says; no implicit provider for missing or unknown values', () => {
    expect(asRemoteStatus(status)?.dns_provider).toBe('cloudflare');
    expect(asRemoteStatus({ ...status, dns_provider: 'namesilo' })?.dns_provider).toBe('namesilo');
    expect(asRemoteStatus({ ...status, dns_provider: undefined })?.dns_provider).toBeNull();
    expect(asRemoteStatus({ ...status, dns_key: false, dns_provider: 'cloudflare' })?.dns_provider).toBe(null);
    expect(asRemoteStatus({ ...status, dns_key: undefined, dns_provider: undefined })?.dns_provider).toBe(null);
    expect(asDnsProvider(true, 'route53')).toBeNull();
    expect(asDnsProvider(true, 42)).toBeNull();
    expect(asDnsProvider(false, 'cloudflare')).toBe(null);
  });
});
