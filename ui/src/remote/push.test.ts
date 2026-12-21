import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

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

import type { PushEnv } from './device';
import { disablePush, enablePush, markPushOffer, pushOfferAnswered, pushOfferDue, subscriptionJson, supportText, syncPush, type PushBrowser } from './push';

const ANDROID = 'Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Mobile Safari/537.36';
const IPHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1';
const KEY = new Uint8Array(65).map((_, i) => (i === 0 ? 4 : i));
const KEY_B64 = btoa(String.fromCharCode(...KEY)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const OTHER_KEY = new Uint8Array(65).map((_, i) => (i === 0 ? 4 : 200 - i));

function fakeSub(key: Uint8Array, endpoint = 'https://fcm.example/send/1') {
  return {
    options: { applicationServerKey: key.buffer, userVisibleOnly: true },
    unsubscribe: vi.fn(async () => true),
    toJSON: () => ({ endpoint, expirationTime: null, keys: { p256dh: 'p256', auth: 'au' } }),
  };
}

/** A browser with notifications: `existing` — its subscription before the press; what subscribe() makes. */
function browser(o: { env?: Partial<PushEnv>; ua?: string; standalone?: boolean; permission?: NotificationPermission; existing?: ReturnType<typeof fakeSub> | null; subscribeError?: Error } = {}) {
  let sub = o.existing ?? null;
  const subscribe = vi.fn(async (opts: PushSubscriptionOptionsInit) => {
    if (o.subscribeError) throw o.subscribeError;
    sub = fakeSub(new Uint8Array(opts.applicationServerKey as ArrayBuffer), 'https://fcm.example/send/new');
    return sub;
  });
  const reg = { pushManager: { getSubscription: vi.fn(async () => sub), subscribe } };
  const requestPermission = vi.fn(async () => o.permission ?? 'granted');
  const b: PushBrowser = {
    env: { secure: true, serviceWorker: true, pushManager: true, notification: true, permission: 'default', ...o.env },
    facts: { ua: o.ua ?? ANDROID, standalone: o.standalone },
    requestPermission,
    register: vi.fn(async () => reg as unknown as ServiceWorkerRegistration),
    existing: vi.fn(async () => reg as unknown as ServiceWorkerRegistration),
  };
  return { b, reg, subscribe, requestPermission, current: () => sub };
}

type Call = { method: string; url: string; body: unknown };
let calls: Call[] = [];
function serverAnswers(map: Record<string, { status: number; body?: unknown }>) {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init: RequestInit = {}) => {
      const method = init.method ?? 'GET';
      calls.push({ method, url, body: init.body ? JSON.parse(String(init.body)) : undefined });
      const a = map[`${method} ${url}`] ?? { status: 204 };
      return new Response(a.body === undefined ? null : JSON.stringify(a.body), { status: a.status });
    }),
  );
}

describe('switching notifications on', () => {
  beforeEach(() => {
    calls = [];
    serverAnswers({ 'GET /api/push': { status: 200, body: { public_key: KEY_B64 } } });
  });
  afterEach(() => vi.unstubAllGlobals());

  it('the happy path: permission first, then the worker, the key, the subscription, PUT /api/push', async () => {
    const f = browser();
    expect(await enablePush(f.b)).toBe(null);
    expect(f.requestPermission).toHaveBeenCalledTimes(1);
    expect(f.subscribe).toHaveBeenCalledWith({ userVisibleOnly: true, applicationServerKey: KEY });
    expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual(['GET /api/push', 'PUT /api/push']);
    expect(calls[1].body).toEqual({ endpoint: 'https://fcm.example/send/new', expirationTime: null, keys: { p256dh: 'p256', auth: 'au' } });
    // the permission is asked before anything that waits on the network (Safari wants it inside the press)
    expect(f.requestPermission.mock.invocationCallOrder[0]).toBeLessThan((f.b.register as ReturnType<typeof vi.fn>).mock.invocationCallOrder[0]);
  });

  it('the person said no — the line how to allow it; closed the question — ask to press again; nothing subscribed', async () => {
    const no = browser({ permission: 'denied' });
    expect(await enablePush(no.b)).toBe(supportText('denied'));
    const later = browser({ permission: 'default' });
    expect(await enablePush(later.b)).toMatch(/закрыт без ответа/);
    expect(no.subscribe).not.toHaveBeenCalled();
    expect(calls).toEqual([]);
  });

  it('blocked before (Notification.permission denied) — not even asked', async () => {
    const f = browser({ env: { permission: 'denied' } });
    expect(await enablePush(f.b)).toBe(supportText('denied'));
    expect(f.requestPermission).not.toHaveBeenCalled();
  });

  it('Safari on an iPhone outside the app (no PushManager) — the line about the home screen', async () => {
    const f = browser({ ua: IPHONE, env: { pushManager: false, notification: false, permission: null } });
    expect(await enablePush(f.b)).toBe(supportText('ios-app-only'));
    expect(supportText('ios-app-only')).toMatch(/На экран «Домой»/);
  });

  it('subscribed again with the same key — the same subscription goes to the server, none new', async () => {
    const f = browser({ existing: fakeSub(KEY) });
    expect(await enablePush(f.b)).toBe(null);
    expect(f.subscribe).not.toHaveBeenCalled();
    expect(calls.at(-1)?.method).toBe('PUT');
  });

  it('a subscription made with an old key (the PC made a new one) goes first, then a new one', async () => {
    const old = fakeSub(OTHER_KEY);
    const f = browser({ existing: old });
    expect(await enablePush(f.b)).toBe(null);
    expect(old.unsubscribe).toHaveBeenCalledTimes(1);
    expect(f.subscribe).toHaveBeenCalledTimes(1);
  });

  it('the push service refuses / the server refuses / a broken key — one line each', async () => {
    const abort = Object.assign(new Error('Registration failed - push service error'), { name: 'AbortError' });
    expect(await enablePush(browser({ subscribeError: abort }).b)).toMatch(/Служба уведомлений браузера не ответила/);

    serverAnswers({ 'GET /api/push': { status: 200, body: { public_key: KEY_B64 } }, 'PUT /api/push': { status: 403, body: { error: 'только устройство', code: 'pc-only' } } });
    expect(await enablePush(browser().b)).toBe('Не включились: только устройство');

    serverAnswers({ 'GET /api/push': { status: 200, body: { public_key: 'not*base64' } } });
    expect(await enablePush(browser().b)).toMatch(/неверный ключ/);

    vi.stubGlobal('fetch', vi.fn(async () => Promise.reject(new TypeError('Failed to fetch'))));
    expect(await enablePush(browser().b)).toBe('Не включились: сервер недоступен (Failed to fetch)');
  });

  it('a subscription without keys cannot be encrypted for — refused', () => {
    expect(subscriptionJson({ toJSON: () => ({ endpoint: 'e', keys: {} }) })).toBe(null);
    expect(subscriptionJson({ toJSON: () => ({ endpoint: 'e', keys: { p256dh: 'p', auth: 'a' } }) })).toEqual({ endpoint: 'e', expirationTime: null, keys: { p256dh: 'p', auth: 'a' } });
  });
});

describe('switching notifications off, and getting them back after a new pairing', () => {
  beforeEach(() => {
    calls = [];
  });
  afterEach(() => vi.unstubAllGlobals());

  it('off: the server forgets first, then the browser; the server refuses → nothing changes', async () => {
    serverAnswers({});
    const sub = fakeSub(KEY);
    const f = browser({ existing: sub, env: { permission: 'granted' } });
    expect(await disablePush(f.b)).toBe(null);
    expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual(['DELETE /api/push']);
    expect(sub.unsubscribe).toHaveBeenCalledTimes(1);

    serverAnswers({ 'DELETE /api/push': { status: 500, body: { error: 'диск занят' } } });
    const kept = fakeSub(KEY);
    expect(await disablePush(browser({ existing: kept, env: { permission: 'granted' } }).b)).toBe('Не выключились: диск занят');
    expect(kept.unsubscribe).not.toHaveBeenCalled();
  });

  it('sync: the browser kept a subscription and the permission, the server has none → it goes back silently', async () => {
    serverAnswers({});
    expect(await syncPush(false, browser({ existing: fakeSub(KEY), env: { permission: 'granted' } }).b)).toBe(true);
    expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual(['PUT /api/push']);
    calls = [];
    expect(await syncPush(true, browser({ existing: fakeSub(KEY), env: { permission: 'granted' } }).b)).toBe(false);
    expect(await syncPush(false, browser({ existing: null, env: { permission: 'granted' } }).b)).toBe(false);
    expect(await syncPush(false, browser({ existing: fakeSub(KEY), env: { permission: 'default' } }).b)).toBe(false);
    expect(calls).toEqual([]);
  });
});

describe('the soft offer after the first pairing', () => {
  let store: Map<string, string>;
  beforeEach(() => {
    store = new Map();
    vi.stubGlobal('localStorage', { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => store.set(k, v), removeItem: (k: string) => store.delete(k) });
  });
  afterEach(() => vi.unstubAllGlobals());

  it('once: marked at pairing, due while it can be switched on, never again after an answer', () => {
    expect(pushOfferDue('ready', false)).toBe(false);
    markPushOffer();
    expect(pushOfferDue('ready', false)).toBe(true);
    pushOfferAnswered();
    expect(pushOfferDue('ready', false)).toBe(false);
    markPushOffer(); // a later pairing of the same browser
    expect(pushOfferDue('ready', false)).toBe(false);
  });

  it('nothing to offer (an iPhone outside the app, blocked, on already) — dropped for good', () => {
    markPushOffer();
    expect(pushOfferDue('ios-app-only', false)).toBe(false);
    markPushOffer();
    expect(pushOfferDue('ready', false)).toBe(false);
  });

  it('no browser storage (private mode) — no offer, no error', () => {
    vi.stubGlobal('localStorage', {
      getItem: () => {
        throw new Error('denied');
      },
      setItem: () => {
        throw new Error('denied');
      },
      removeItem: () => {},
    });
    markPushOffer();
    expect(pushOfferDue('ready', false)).toBe(false);
  });
});
