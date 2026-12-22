import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const wsMock = vi.hoisted(() => ({ close: vi.fn(), connect: vi.fn(), handlers: {} as Record<string, unknown> }));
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
  return { ApiError, ws: wsMock };
});

import {
  PAIRED_HINT,
  PC_WAIT_MS,
  RECHECK_MS,
  SOCKET_RECHECK_DELAY_MS,
  apiPath,
  canChangeSettings,
  decide,
  getAccess,
  guardFetch,
  guardSocket,
  guardedPath,
  isDevice,
  lostAccess,
  markJustPaired,
  recheckAccess,
  resetAccess,
  startAccess,
  subscribeAccess,
  unpairSelf,
  updateMeDevice,
} from './access';

const PC = { protocol: 'http:', hostname: '127.0.0.1' };
const DEVICE = { protocol: 'https:', hostname: 'qed.example.com' };
const device = { id: 'd1', name: 'iPhone · Safari', added: '2026-10-23T10:00:00Z', last_seen: null, online: true, push: false };

/** The server as a list of answers to /api/me (the last one repeats); other paths answer 200 {}. */
function server(...me: Array<number | 'hang' | 'down' | object>) {
  const asked: string[] = [];
  const fetch = vi.fn(async (url: string, init: RequestInit = {}) => {
    asked.push(`${init.method ?? 'GET'} ${url}`);
    if (url !== '/api/me') return new Response('{}', { status: 200 });
    const a = me.length > 1 ? me.shift()! : me[0];
    if (a === 'hang') return new Promise<Response>(() => {});
    if (a === 'down') throw new TypeError('Failed to fetch');
    if (typeof a === 'number') return new Response(JSON.stringify({ error: 'нет доступа', code: a === 401 ? 'unpaired' : undefined }), { status: a });
    return new Response(JSON.stringify(a), { status: 200 });
  });
  vi.stubGlobal('fetch', fetch);
  return { fetch, asked };
}
const flush = async () => {
  for (let i = 0; i < 5; i++) await Promise.resolve();
};

describe('may this page show the board', () => {
  beforeEach(() => {
    resetAccess();
    wsMock.close.mockReset();
    wsMock.connect.mockReset();
    wsMock.handlers = {};
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('the decision: 401 → pairing; an answer → board; no answer → the PC board starts, a device page waits', () => {
    expect(decide({ kind: 'unpaired' }, true)).toBe('pair');
    expect(decide({ kind: 'unpaired' }, false)).toBe('pair');
    expect(decide({ kind: 'me', me: { where: 'pc', remote_url: null } }, false)).toBe('board');
    expect(decide({ kind: 'failed', problem: 'x' }, false)).toBe('board');
    expect(decide({ kind: 'failed', problem: 'x' }, true)).toBe('offline');
  });

  it('the PC board: /api/me says pc → the board starts once', async () => {
    server({ where: 'pc', remote_url: 'https://qed.example.com' });
    const boot = vi.fn();
    await startAccess(boot, PC);
    expect(getAccess().phase).toBe('board');
    expect(getAccess().me).toEqual({ where: 'pc', remote_url: 'https://qed.example.com' });
    expect(boot).toHaveBeenCalledTimes(1);
    expect(isDevice()).toBe(false);
  });

  it('the PC board does not wait for a server that hangs or is down — nor for an old one (404)', async () => {
    vi.useFakeTimers();
    server('hang');
    const boot = vi.fn();
    const started = startAccess(boot, PC);
    await vi.advanceTimersByTimeAsync(PC_WAIT_MS);
    await started;
    expect(boot).toHaveBeenCalledTimes(1);
    expect(getAccess().me).toBe(null);
    vi.useRealTimers();

    for (const a of ['down', 404] as const) {
      resetAccess();
      server(a);
      const b = vi.fn();
      await startAccess(b, PC);
      expect(b).toHaveBeenCalledTimes(1);
      expect(getAccess().phase).toBe('board');
    }
  });

  it('a device without access: the pairing screen, the board never starts (no WebSocket)', async () => {
    server(401);
    const boot = vi.fn();
    await startAccess(boot, DEVICE);
    expect(getAccess().phase).toBe('pair');
    expect(getAccess().reason).toBe(null);
    expect(boot).not.toHaveBeenCalled();
  });

  it('a paired device: the board, and the page knows it is a device', async () => {
    server({ where: 'device', remote_url: 'https://qed.example.com', device });
    const boot = vi.fn();
    await startAccess(boot, DEVICE);
    expect(getAccess().phase).toBe('board');
    expect(isDevice()).toBe(true);
    expect(boot).toHaveBeenCalledTimes(1);
  });

  it('a device page without an answer waits for the PC and asks again by itself', async () => {
    vi.useFakeTimers();
    const s = server('down', 'down', { where: 'device', remote_url: 'https://qed.example.com', device });
    const boot = vi.fn();
    await startAccess(boot, DEVICE);
    expect(getAccess().phase).toBe('offline');
    expect(getAccess().problem).toBe('сервер недоступен (Failed to fetch)');
    await vi.advanceTimersByTimeAsync(1000); // the first pause
    expect(getAccess().phase).toBe('offline');
    await vi.advanceTimersByTimeAsync(2000); // the second
    expect(getAccess().phase).toBe('board');
    expect(boot).toHaveBeenCalledTimes(1);
    expect(s.asked.filter((a) => a === 'GET /api/me')).toHaveLength(3);
  });

  it('approved a moment ago, and the reload came back without the cookie → the pairing screen says why', async () => {
    const store = new Map<string, string>();
    vi.stubGlobal('sessionStorage', { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => store.set(k, v), removeItem: (k: string) => store.delete(k) });
    markJustPaired();
    server(401);
    await startAccess(vi.fn(), DEVICE);
    expect(getAccess().reason).toBe('no-cookie');
    expect(store.size).toBe(0);
  });

  it('T-282: previously-paired device boots in parallel with /api/me; 401 revokes and closes WS; offline closes WS and reconnects on recovery', async () => {
    const ls = new Map<string, string>([[PAIRED_HINT, '1']]);
    vi.stubGlobal('localStorage', {
      getItem: (k: string) => ls.get(k) ?? null,
      setItem: (k: string, v: string) => ls.set(k, v),
      removeItem: (k: string) => ls.delete(k),
    });

    // 1. Happy path: boot() runs immediately while /api/me is still in flight
    let resolveMe!: (r: Response) => void;
    vi.stubGlobal('fetch', vi.fn(() => new Promise<Response>((r) => { resolveMe = r; })));
    const boot1 = vi.fn();
    const pending1 = startAccess(boot1, DEVICE);
    expect(boot1).toHaveBeenCalledTimes(1); // ran BEFORE /api/me returned!
    resolveMe(new Response(JSON.stringify({ where: 'device', remote_url: 'https://qed.example.com', device }), { status: 200 }));
    await pending1;
    expect(boot1).toHaveBeenCalledTimes(1);
    expect(getAccess().phase).toBe('board');
    expect(ls.get(PAIRED_HINT)).toBe('1');

    // 2. Revoked while closed: boot ran optimistically, /api/me 401 closes WS, clears hint, shows pair screen
    resetAccess();
    wsMock.close.mockReset();
    server(401);
    const boot2 = vi.fn();
    await startAccess(boot2, DEVICE);
    expect(boot2).toHaveBeenCalledTimes(1);
    expect(wsMock.close).toHaveBeenCalledTimes(1);
    expect(ls.has(PAIRED_HINT)).toBe(false);
    expect(getAccess().phase).toBe('pair');

    // 3. Offline then recovers: closes optimistic WS during offline, reconnects WS once /api/me recovers
    vi.useFakeTimers();
    ls.set(PAIRED_HINT, '1');
    resetAccess();
    wsMock.close.mockReset();
    wsMock.connect.mockReset();
    server('down', { where: 'device', remote_url: 'https://qed.example.com', device });
    const boot3 = vi.fn();
    await startAccess(boot3, DEVICE);
    expect(getAccess().phase).toBe('offline');
    expect(wsMock.close).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1000);
    expect(getAccess().phase).toBe('board');
    expect(wsMock.connect).toHaveBeenCalledTimes(1);
  });
});

describe('a device losing its access while its board is open', () => {
  beforeEach(async () => {
    resetAccess();
    wsMock.close.mockReset();
    wsMock.handlers = {};
    server({ where: 'device', remote_url: 'https://qed.example.com', device });
    await startAccess(vi.fn(), DEVICE);
  });
  afterEach(() => vi.unstubAllGlobals());

  it('lost: no reconnects, the pairing screen with the reason', () => {
    lostAccess('revoked');
    expect(wsMock.close).toHaveBeenCalledTimes(1);
    expect(getAccess()).toMatchObject({ phase: 'pair', reason: 'revoked' });
    lostAccess('revoked'); // a second close of the socket changes nothing
    expect(wsMock.close).toHaveBeenCalledTimes(1);
  });

  it('a close or a 401 asks /api/me again — once per RECHECK_MS; 401 there → the pairing screen', async () => {
    const s = server({ where: 'device', remote_url: 'https://qed.example.com', device }, 401);
    await recheckAccess(1_000_000);
    expect(getAccess().phase).toBe('board');
    await recheckAccess(1_000_000 + RECHECK_MS - 1); // too soon: not asked
    expect(s.asked).toHaveLength(1);
    await recheckAccess(1_000_000 + RECHECK_MS);
    expect(getAccess()).toMatchObject({ phase: 'pair', reason: 'revoked' });
    expect(wsMock.close).toHaveBeenCalled();
  });

  it('not while the page is hidden (a sleeping phone): no request; back in sight — asked', async () => {
    const s = server(401);
    vi.stubGlobal('document', { hidden: true });
    await recheckAccess(2_000_000);
    expect(s.asked).toEqual([]);
    expect(getAccess().phase).toBe('board');
    vi.stubGlobal('document', { hidden: false });
    await recheckAccess(2_000_001); // the skipped check did not take the 5 s
    expect(s.asked).toEqual(['GET /api/me']);
    expect(getAccess().phase).toBe('pair');
  });

  it('the socket: a close schedules /api/me after SOCKET_RECHECK_DELAY_MS; a quick reopen cancels it (T-282)', async () => {
    vi.useFakeTimers();
    const prevClose = vi.fn();
    const prevOpen = vi.fn();
    const onUnpaired = vi.fn();
    wsMock.handlers = { onClose: prevClose, onOpen: prevOpen, onUnpaired };
    const s = server(401);
    guardSocket();
    expect(wsMock.handlers.onUnpaired).toBe(onUnpaired);
    // Quick reconnect: onOpen arrives before SOCKET_RECHECK_DELAY_MS → no /api/me asked
    (wsMock.handlers.onClose as () => void)();
    expect(prevClose).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(SOCKET_RECHECK_DELAY_MS - 100);
    (wsMock.handlers.onOpen as () => void)();
    expect(prevOpen).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(SOCKET_RECHECK_DELAY_MS);
    expect(s.asked).toEqual([]);
    expect(getAccess().phase).toBe('board');

    // Sustained close (refused upgrade on revoked device): asks /api/me after SOCKET_RECHECK_DELAY_MS → pair screen
    (wsMock.handlers.onClose as () => void)();
    await vi.advanceTimersByTimeAsync(SOCKET_RECHECK_DELAY_MS);
    expect(s.asked).toEqual(['GET /api/me']);
    expect(getAccess()).toMatchObject({ phase: 'pair', reason: 'revoked' });
    vi.useRealTimers();
  });

  it('REST: a 401 of the board’s routes asks /api/me; /api/me and the pairing routes do not', async () => {
    expect(guardedPath('/api/state')).toBe(true);
    expect(guardedPath('/api/me')).toBe(false);
    expect(guardedPath('/api/pair/status')).toBe(false);
    expect(guardedPath('/assets/x.js')).toBe(false);
    expect(apiPath('/api/state?records=1', 'https://qed.example.com/')).toBe('/api/state');
    expect(apiPath(new URL('https://qed.example.com/api/limits'), 'https://qed.example.com/')).toBe('/api/limits');
    expect(apiPath('https://evil.example/api/state', 'https://qed.example.com/')).toBe('');

    const answers: Record<string, number> = { '/api/limits': 401, '/api/me': 401 };
    const orig = vi.fn(async (input: RequestInfo | URL) => new Response('{}', { status: answers[String(input)] ?? 200 }));
    const win = { fetch: orig as unknown as typeof fetch, location: { href: 'https://qed.example.com/' } };
    vi.stubGlobal('fetch', (...a: Parameters<typeof fetch>) => win.fetch(...a));
    guardFetch(win);
    const res = await win.fetch('/api/limits');
    expect(res.status).toBe(401); // the caller sees the answer untouched
    await flush();
    await flush();
    expect(orig.mock.calls.map((c) => String(c[0]))).toEqual(['/api/limits', '/api/me']);
    expect(getAccess().phase).toBe('pair');
  });

  it('«Отвязать»: the 4401 that comes with it reads «unpaired here», not «revoked on the PC»', async () => {
    let release!: () => void;
    vi.stubGlobal(
      'fetch',
      vi.fn(
        () =>
          new Promise<Response>((r) => {
            release = () => r(new Response(null, { status: 204 }));
          }),
      ),
    );
    const done = unpairSelf();
    await flush();
    lostAccess('revoked'); // the server closed the socket before it answered
    release();
    expect(await done).toBe(null);
    expect(getAccess()).toMatchObject({ phase: 'pair', reason: 'unpaired' });
  });

  it('«Отвязать» refused → why, the board stays', async () => {
    server(500);
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ error: 'диск занят' }), { status: 500 })));
    expect(await unpairSelf()).toBe('диск занят');
    expect(getAccess().phase).toBe('board');
  });

  it('T-341: canChangeSettings follows permissions.settings and updateMeDevice applies live WS updates', async () => {
    expect(canChangeSettings()).toBe(false);
    const changes = vi.fn();
    const off = subscribeAccess(changes);
    updateMeDevice({ ...device, permissions: { board: true, files: false, commands: false, settings: true } });
    expect(canChangeSettings()).toBe(true);
    expect(changes).toHaveBeenCalledTimes(1);
    updateMeDevice({ ...device, permissions: { board: true, files: false, commands: false, settings: false } });
    expect(canChangeSettings()).toBe(false);
    expect(changes).toHaveBeenCalledTimes(2);
    off();

    // On the PC board, canChangeSettings is always true and updateMeDevice is ignored
    resetAccess({ phase: 'board', me: { where: 'pc', remote_url: 'https://qed.example.com' } });
    expect(canChangeSettings()).toBe(true);
    updateMeDevice({ ...device, permissions: { board: true, files: false, commands: false, settings: false } });
    expect(getAccess().me?.where).toBe('pc');
    expect(canChangeSettings()).toBe(true);
  });
});
