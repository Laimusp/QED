import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import source from '../../public/sw.js?raw';
import favicon from '../../public/favicon.svg?raw';
import manifest from '../../public/manifest.webmanifest?raw';

const ORIGIN = 'https://qed.example.com';

type Handler = (event: Record<string, unknown>) => void;
interface FakeClient {
  url: string;
  focused: boolean;
  visibilityState: 'visible' | 'hidden';
  focus: ReturnType<typeof vi.fn>;
  postMessage: ReturnType<typeof vi.fn>;
}

/** sw.js run against a fake `self`: its handlers, what it showed, what it opened. */
function worker(windows: FakeClient[] = []) {
  const handlers = new Map<string, Handler>();
  const self = {
    location: { origin: ORIGIN },
    addEventListener: (type: string, h: Handler) => handlers.set(type, h),
    skipWaiting: vi.fn(),
    clients: { claim: vi.fn(async () => {}), matchAll: vi.fn(async () => windows), openWindow: vi.fn(async () => null) },
    registration: { showNotification: vi.fn(async () => {}), pushManager: { subscribe: vi.fn() } },
  };
  new Function('self', source)(self);
  const fire = async (type: string, extra: Record<string, unknown> = {}) => {
    const waits: Promise<unknown>[] = [];
    handlers.get(type)?.({ waitUntil: (p: Promise<unknown>) => waits.push(p), ...extra });
    await Promise.all(waits);
  };
  return { self, handlers, fire };
}
const push = (payload: unknown) => ({ data: { json: () => (typeof payload === 'string' ? JSON.parse(payload) : payload) } });
const win = (url: string, focused = false, visibilityState: 'visible' | 'hidden' = 'hidden'): FakeClient => ({ url, focused, visibilityState, focus: vi.fn(async () => {}), postMessage: vi.fn() });

describe('the service worker of notifications', () => {
  let w: ReturnType<typeof worker>;
  beforeEach(() => {
    w = worker();
  });

  it('takes over at once', async () => {
    await w.fire('install');
    expect(w.self.skipWaiting).toHaveBeenCalled();
    await w.fire('activate');
    expect(w.self.clients.claim).toHaveBeenCalled();
  });

  it('a push → the notification of PushPayload; the same session replaces and still rings', async () => {
    const icon = JSON.parse(manifest).icons.find((ic: { sizes: string }) => ic.sizes === '192x192').src;
    await w.fire('push', push({ title: 'QED', body: 'T-034 «Доступ» ждёт тебя: какой домен?', tag: 'sess-1', url: '/?open=sess-1' }));
    expect(w.self.registration.showNotification).toHaveBeenCalledWith('QED', {
      body: 'T-034 «Доступ» ждёт тебя: какой домен?',
      tag: 'sess-1',
      renotify: true,
      data: { url: '/?open=sess-1' },
      icon,
      badge: icon,
      lang: 'ru',
    });
  });

  it('an empty or broken push still shows a notification (userVisibleOnly), without a tag', async () => {
    await w.fire('push', { data: null });
    await w.fire('push', push('{'.concat('broken')));
    for (const call of w.self.registration.showNotification.mock.calls as unknown as Array<[string, Record<string, unknown>]>) {
      expect(call[0]).toBe('QED');
      expect(call[1]).toMatchObject({ body: 'Сессия ждёт тебя', data: { url: '/' } });
      expect(call[1]).not.toHaveProperty('tag');
      expect(call[1]).not.toHaveProperty('renotify');
    }
  });

  it('a push never leads to another site', async () => {
    for (const url of ['//evil.example/x', '/\\evil.example', 'https://evil.example/?open=1', 'javascript:alert(1)', 42]) {
      await w.fire('push', push({ title: 'QED', body: 'b', tag: 't', url }));
      const opts = (w.self.registration.showNotification.mock.calls.at(-1) as unknown as [string, { data: { url: string } }])[1];
      expect(opts.data.url).toBe('/');
    }
  });

  it('a click: an open board comes forward and opens the terminal itself (no reload)', async () => {
    const hidden = win(`${ORIGIN}/`);
    const visible = win(`${ORIGIN}/?x=1`, false, 'visible');
    const other = win('https://elsewhere.example/', true, 'visible');
    const ww = worker([other, hidden, visible]);
    const close = vi.fn();
    await ww.fire('notificationclick', { notification: { close, data: { url: '/?open=sess-1' } } });
    expect(close).toHaveBeenCalled();
    expect(visible.focus).toHaveBeenCalled();
    expect(visible.postMessage).toHaveBeenCalledWith({ type: 'open', url: `${ORIGIN}/?open=sess-1` });
    expect(hidden.postMessage).not.toHaveBeenCalled();
    expect(other.postMessage).not.toHaveBeenCalled();
    expect(ww.self.clients.openWindow).not.toHaveBeenCalled();
  });

  it('a click with no board open → a new window at the address', async () => {
    await w.fire('notificationclick', { notification: { close: vi.fn(), data: { url: '/?open=sess-2' } } });
    expect(w.self.clients.openWindow).toHaveBeenCalledWith(`${ORIGIN}/?open=sess-2`);
  });

  describe('requests', () => {
    afterEach(() => vi.unstubAllGlobals());
    /** fires `fetch` for a request of this mode: what it answered with, or null — not taken (the browser goes itself) */
    const request = async (mode: string) => {
      let answer: Promise<Response> | null = null;
      w.handlers.get('fetch')?.({ request: { mode, url: `${ORIGIN}/` }, respondWith: (p: Promise<Response>) => (answer = p) });
      return answer ? await (answer as Promise<Response>) : null;
    };

    it('anything but a navigation is not touched (no respondWith), nothing is fetched by the worker', async () => {
      const net = vi.fn();
      vi.stubGlobal('fetch', net);
      for (const mode of ['cors', 'same-origin', 'no-cors', 'websocket']) expect(await request(mode)).toBe(null);
      expect(net).not.toHaveBeenCalled();
    });

    it('a navigation goes to the network as it is; its answer passes untouched, an HTTP error too', async () => {
      vi.stubGlobal('fetch', vi.fn(async () => new Response('<html>доска</html>', { status: 200 })));
      expect(await (await request('navigate'))!.text()).toBe('<html>доска</html>');
      vi.stubGlobal('fetch', vi.fn(async () => new Response('нет', { status: 500 })));
      expect((await request('navigate'))!.status).toBe(500);
    });

    it('the network failed → «Нет связи с ПК» built in: dark, no files to load, «Повторить» reloads', async () => {
      vi.stubGlobal('fetch', vi.fn(async () => Promise.reject(new TypeError('Failed to fetch'))));
      const res = (await request('navigate'))!;
      expect(res.status).toBe(503);
      expect(res.headers.get('content-type')).toBe('text/html; charset=utf-8');
      expect(res.headers.get('cache-control')).toBe('no-store');
      const html = await res.text();
      expect(html).toContain('<h1>Нет связи с ПК</h1>');
      expect(html).toContain('На ПК должен быть запущен QED (значок у часов) и работать интернет.');
      expect(html).toContain('onclick="location.reload()">Повторить</button>');
      expect(html).toContain('background: #161513');
      const embedded = /data:image\/svg\+xml;base64,([A-Za-z0-9+/=]+)/.exec(html)!;
      expect(new TextDecoder().decode(Uint8Array.from(atob(embedded[1]), (ch) => ch.charCodeAt(0)))).toBe(favicon);
      expect(html).toContain(`<link rel="icon" href="${embedded[0]}">`);
      expect(html).toContain(`<div class="brand"><img src="${embedded[0]}"`);
      expect(html.replaceAll(`<link rel="icon" href="${embedded[0]}">`, '').replaceAll(`src="${embedded[0]}"`, '')).not.toMatch(/<link|src=|url\(|@import/);
      expect(html).not.toMatch(/готово|сделано|заверш|done/i);
    });
  });

  it('focus refused → the message still goes', async () => {
    const b = win(`${ORIGIN}/`, true, 'visible');
    b.focus.mockRejectedValueOnce(new Error('not allowed'));
    const ww = worker([b]);
    await ww.fire('notificationclick', { notification: { close: vi.fn(), data: { url: '/?open=s' } } });
    expect(b.postMessage).toHaveBeenCalledWith({ type: 'open', url: `${ORIGIN}/?open=s` });
  });
});
