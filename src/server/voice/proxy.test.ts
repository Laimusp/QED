import { sampleLoginUrl } from '../../../test/helpers/urls.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import dns from 'node:dns';
import net from 'node:net';
import { orRequest } from './openrouter.js';
import { isLoopbackHost, openTunnel, parseProxy, proxyLine, proxyView, withKind, type Proxy } from './proxy.js';
import { fakeOpenRouter, fakeProxy, type FakeOpenRouter, type FakeProxy } from './fakes-testkit.js';

const ok = (text: string): Proxy => {
  const r = parseProxy(text);
  if ('error' in r) throw new Error(`${text}: ${r.error}`);
  return r.proxy;
};

describe('parseProxy: the forms of proxy sites', () => {
  const cases: Array<[string, Proxy]> = [
    ['1.2.3.4:8080', { kind: null, host: '1.2.3.4', port: 8080 }],
    ['  1.2.3.4:8080\n', { kind: null, host: '1.2.3.4', port: 8080 }],
    ['proxy.example.com:3128', { kind: null, host: 'proxy.example.com', port: 3128 }],
    ['[2001:db8::1]:1080', { kind: null, host: '2001:db8::1', port: 1080 }],
    ['http://1.2.3.4:8080', { kind: 'http', host: '1.2.3.4', port: 8080 }],
    ['https://proxy.example.com:443/', { kind: 'https', host: 'proxy.example.com', port: 443 }],
    [sampleLoginUrl('socks5://1.2.3.4:1080', 'user', 'pass'), { kind: 'socks5', host: '1.2.3.4', port: 1080, user: 'user', pass: 'pass' }],
    [sampleLoginUrl('socks5h://1.2.3.4:1080', 'user', 'p%40ss'), { kind: 'socks5', host: '1.2.3.4', port: 1080, user: 'user', pass: 'p@ss' }],
    ['SOCKS4://1.2.3.4:1080', { kind: 'socks4', host: '1.2.3.4', port: 1080 }],
    ['socks://1.2.3.4:1080', { kind: 'socks5', host: '1.2.3.4', port: 1080 }],
    ['http://proxy.example.com', { kind: 'http', host: 'proxy.example.com', port: 80 }],
    [sampleLoginUrl('http://1.2.3.4:8080', 'user', 'pa/ss'), { kind: 'http', host: '1.2.3.4', port: 8080, user: 'user', pass: 'pa/ss' }],
    ['user:pass@1.2.3.4:8080', { kind: null, host: '1.2.3.4', port: 8080, user: 'user', pass: 'pass' }],
    ['us@er:p@ss@1.2.3.4:8080', { kind: null, host: '1.2.3.4', port: 8080, user: 'us@er', pass: 'p@ss' }],
    ['1.2.3.4:8080@user:pass', { kind: null, host: '1.2.3.4', port: 8080, user: 'user', pass: 'pass' }],
    ['1.2.3.4:8080:user:pass', { kind: null, host: '1.2.3.4', port: 8080, user: 'user', pass: 'pass' }],
    ['1.2.3.4:8080:user:pa:ss', { kind: null, host: '1.2.3.4', port: 8080, user: 'user', pass: 'pa:ss' }],
    ['user:pass:1.2.3.4:8080', { kind: null, host: '1.2.3.4', port: 8080, user: 'user', pass: 'pass' }],
    ['proxy.example.com:3128:login:secret', { kind: null, host: 'proxy.example.com', port: 3128, user: 'login', pass: 'secret' }],
    ['1.2.3.4:1080:userid', { kind: null, host: '1.2.3.4', port: 1080, user: 'userid' }],
    ['1.2.3.4 8080 user pass', { kind: null, host: '1.2.3.4', port: 8080, user: 'user', pass: 'pass' }],
    ['1.2.3.4:8080 user:pass', { kind: null, host: '1.2.3.4', port: 8080, user: 'user', pass: 'pass' }],
    ['1.2.3.4\t8080\tuser\tpass', { kind: null, host: '1.2.3.4', port: 8080, user: 'user', pass: 'pass' }],
    ['1.2.3.4|8080|user|pass', { kind: null, host: '1.2.3.4', port: 8080, user: 'user', pass: 'pass' }],
    ['1.2.3.4;8080;user;pass', { kind: null, host: '1.2.3.4', port: 8080, user: 'user', pass: 'pass' }],
    ['socks5 1.2.3.4:1080', { kind: 'socks5', host: '1.2.3.4', port: 1080 }],
    ['socks5:1.2.3.4:1080:user:pass', { kind: 'socks5', host: '1.2.3.4', port: 1080, user: 'user', pass: 'pass' }],
    ['1.2.3.4:1080 socks5', { kind: 'socks5', host: '1.2.3.4', port: 1080 }],
    ['1.2.3.4:8080:user:pass:http', { kind: 'http', host: '1.2.3.4', port: 8080, user: 'user', pass: 'pass' }],
    ['"1.2.3.4:8080"', { kind: null, host: '1.2.3.4', port: 8080 }],
    ['1.2.3.4:8080\n5.6.7.8:3128', { kind: null, host: '1.2.3.4', port: 8080 }],
    ['IP: 1.2.3.4\nPort: 8000\nLogin: user\nPassword: pass\nType: SOCKS5', { kind: 'socks5', host: '1.2.3.4', port: 8000, user: 'user', pass: 'pass' }],
    ['IP-адрес: 1.2.3.4\nПорт: 8000\nЛогин: user\nПароль: pass', { kind: null, host: '1.2.3.4', port: 8000, user: 'user', pass: 'pass' }],
    ['Host=1.2.3.4 Port=3128 Username=u Password=p Protocol=http', { kind: 'http', host: '1.2.3.4', port: 3128, user: 'u', pass: 'p' }],
  ];
  for (const [text, want] of cases) {
    it(JSON.stringify(text), () => expect(ok(text)).toEqual(want));
  }

  it('says what is wrong in words, never throws', () => {
    for (const bad of ['', '   ', 'not a proxy', 'proxy://1.2.3.4', '1.2.3.4', '1.2.3.4:99999', 'ftp://1.2.3.4:21', 'user:pass@nohost', '999.1.1.1:80']) {
      const r = parseProxy(bad);
      expect('error' in r, bad).toBe(true);
      if ('error' in r) expect(r.error).toMatch(/→/);
    }
  });

  it('keeps a line the next read gives back the same, the password encoded', () => {
    for (const p of [ok(sampleLoginUrl('socks5://1.2.3.4:1080', 'us er', 'p@ss:w')), ok('1.2.3.4:8080:user:pa:ss'), ok('[2001:db8::1]:1080'), withKind(ok('1.2.3.4:8080'), 'https')]) {
      expect(ok(proxyLine(p))).toEqual(p);
    }
    expect(proxyLine(ok(sampleLoginUrl('socks5://1.2.3.4:1080', 'u', 'p')))).toBe(sampleLoginUrl('socks5://1.2.3.4:1080', 'u', 'p'));
  });

  it('shows the board no password', () => {
    expect(proxyView(ok(sampleLoginUrl('socks5://1.2.3.4:1080', 'user', 'secret')))).toEqual({ kind: 'socks5', host: '1.2.3.4', port: 1080, login: true });
  });
});

describe('the tunnel to OpenRouter through each kind of proxy', () => {
  let or: FakeOpenRouter;
  let px: FakeProxy | null = null;
  afterEach(async () => {
    await px?.close();
    px = null;
    await or?.close();
  });

  const through = async (p: Proxy & { kind: NonNullable<Proxy['kind']> }) => {
    or = await fakeOpenRouter();
    return orRequest({ method: 'GET', path: '/api/v1/key', key: or.key, proxy: p, timeoutMs: 5000, base: or.base });
  };

  for (const kind of ['http', 'socks5', 'socks4'] as const) {
    it(`${kind}: without a login`, async () => {
      px = await fakeProxy(kind);
      const a = await through({ kind, host: '127.0.0.1', port: px.port });
      expect(a.status).toBe(200);
      expect(a.ms).toBeGreaterThanOrEqual(0);
      expect(px.tunnels).toHaveLength(1);
    });

    it(`${kind}: with a login`, async () => {
      px = await fakeProxy(kind, { user: 'u', pass: 'p:w' });
      const a = await through({ kind, host: '127.0.0.1', port: px.port, user: 'u', pass: 'p:w' });
      expect(a.status).toBe(200);
    });
  }

  it('socks5 sends the name for the proxy to resolve', async () => {
    px = await fakeProxy('socks5');
    or = await fakeOpenRouter();
    const base = or.base.replace('127.0.0.1', 'localhost');
    const a = await orRequest({ method: 'GET', path: '/api/v1/key', proxy: { kind: 'socks5', host: '127.0.0.1', port: px.port }, timeoutMs: 5000, base });
    expect(a.status).toBe(401);
    expect(px.tunnels[0]).toMatch(/^localhost:/);
  });

  it('a wrong login is said in words', async () => {
    px = await fakeProxy('http', { user: 'u', pass: 'p' });
    await expect(through({ kind: 'http', host: '127.0.0.1', port: px.port, user: 'u', pass: 'x' })).rejects.toThrow(/не принял логин и пароль/);
    await px.close();
    px = await fakeProxy('socks5', { user: 'u', pass: 'p' });
    await expect(through({ kind: 'socks5', host: '127.0.0.1', port: px.port, user: 'u', pass: 'x' })).rejects.toThrow(/не принял логин и пароль/);
    await px.close();
    px = await fakeProxy('socks5', { user: 'u', pass: 'p' });
    await expect(through({ kind: 'socks5', host: '127.0.0.1', port: px.port })).rejects.toThrow(/просит логин и пароль/);
  });

  it('a proxy of another kind is told apart (the check tries the next kind)', async () => {
    px = await fakeProxy('socks5');
    await expect(through({ kind: 'http', host: '127.0.0.1', port: px.port })).rejects.toMatchObject({ wrongKind: true });
  });

  it('a proxy that is down: refused at once; silent — the deadline', async () => {
    const free = net.createServer();
    await new Promise<void>((r) => free.listen(0, '127.0.0.1', r));
    const port = (free.address() as net.AddressInfo).port;
    await new Promise<void>((r) => free.close(() => r()));
    await expect(through({ kind: 'http', host: '127.0.0.1', port })).rejects.toThrow(/не принимает соединения.*\(ECONNREFUSED\)/);

    const silent = net.createServer(() => {});
    await new Promise<void>((r) => silent.listen(0, '127.0.0.1', r));
    try {
      const sport = (silent.address() as net.AddressInfo).port;
      await expect(orRequest({ method: 'GET', path: '/api/v1/key', proxy: { kind: 'socks5', host: '127.0.0.1', port: sport }, timeoutMs: 300, base: or.base })).rejects.toThrow(/OpenRouter не ответил за/);
    } finally {
      silent.close();
    }
  });

  it('T-431: aborting or timing out SOCKS4 during a delayed DNS lookup rejects promptly without uncaughtException or post-destroy exchange', async () => {
    const serverSockets = new Set<net.Socket>();
    let receivedBytes = 0;
    const socksServer = net.createServer((s) => {
      serverSockets.add(s);
      s.on('data', (chunk) => {
        receivedBytes += chunk.length;
      });
      s.on('close', () => serverSockets.delete(s));
      s.on('error', () => undefined);
    });
    await new Promise<void>((r) => socksServer.listen(0, '127.0.0.1', r));
    const port = (socksServer.address() as net.AddressInfo).port;

    const uncaught: Error[] = [];
    const onUncaught = (err: Error) => {
      uncaught.push(err);
    };
    process.on('uncaughtException', onUncaught);

    let resolveDns!: (res: { address: string; family: number }) => void;
    let rejectDns!: (err: Error) => void;
    let onLookupStarted!: () => void;
    let lookupStarted = new Promise<void>((r) => {
      onLookupStarted = r;
    });
    const lookupSpy = vi.spyOn(dns.promises, 'lookup').mockImplementation((() => {
      onLookupStarted();
      return new Promise<{ address: string; family: number }>((resolve, reject) => {
        resolveDns = resolve;
        rejectDns = reject;
      });
    }) as unknown as typeof dns.promises.lookup);

    try {
      // 1) Explicit AbortController abort during pending DNS lookup (late DNS resolve)
      const ac = new AbortController();
      const abortErr = Object.assign(new Error('dns wait cancelled'), { name: 'TimeoutError' });
      const p1 = openTunnel({ kind: 'socks4', host: '127.0.0.1', port }, 'slow-dns.example.invalid', 443, ac.signal);
      const p1Check = expect(p1).rejects.toThrow('dns wait cancelled');
      await lookupStarted;
      const t0 = Date.now();
      ac.abort(abortErr);
      await p1Check;
      expect(Date.now() - t0).toBeLessThan(2_000);
      // Late DNS completion after abort must not write to the destroyed socket or throw
      resolveDns({ address: '198.51.100.1', family: 4 });
      await new Promise((r) => setTimeout(r, 40));

      // 2) Delayed timeout started deterministically after entering lookup (late DNS rejection)
      lookupStarted = new Promise<void>((r) => {
        onLookupStarted = r;
      });
      const ac2 = new AbortController();
      const timeoutErr = Object.assign(new Error('dns lookup timed out'), { name: 'TimeoutError' });
      const p2 = openTunnel({ kind: 'socks4', host: '127.0.0.1', port }, 'slow-dns-2.example.invalid', 443, ac2.signal);
      const p2Check = expect(p2).rejects.toThrow('dns lookup timed out');
      await lookupStarted;
      const t1 = Date.now();
      const timer = setTimeout(() => ac2.abort(timeoutErr), 40);
      try {
        await p2Check;
      } finally {
        clearTimeout(timer);
      }
      expect(Date.now() - t1).toBeLessThan(2_000);
      rejectDns(Object.assign(new Error('late dns error'), { code: 'ENOTFOUND' }));
      await new Promise((r) => setTimeout(r, 40));

      // 3) Proxy closes/resets the TCP socket while DNS lookup is pending -> fails immediately (no waiting for timeout)
      lookupStarted = new Promise<void>((r) => {
        onLookupStarted = r;
      });
      const ac3 = new AbortController();
      const p3 = openTunnel({ kind: 'socks4', host: '127.0.0.1', port }, 'slow-dns-3.example.invalid', 443, ac3.signal);
      const p3Check = expect(p3).rejects.toThrow(/прокси/);
      await lookupStarted;
      const t2 = Date.now();
      for (const s of serverSockets) s.resetAndDestroy();
      await p3Check;
      expect(Date.now() - t2).toBeLessThan(2_000);
      resolveDns({ address: '198.51.100.3', family: 4 });
      await new Promise((r) => setTimeout(r, 40));

      expect(receivedBytes).toBe(0);
      expect(uncaught).toEqual([]);
      await vi.waitFor(() => expect(serverSockets.size).toBe(0), { timeout: 3_000, interval: 20 });
    } finally {
      lookupSpy.mockRestore();
      process.off('uncaughtException', onUncaught);
      for (const s of serverSockets) s.destroy();
      socksServer.close();
    }
  });

  it('T-431: isLoopbackHost recognizes IPv4, IPv6 and normalized IPv4-mapped loopback while keeping external IPv4-mapped remote', () => {
    for (const local of [
      'localhost',
      'LOCALHOST.',
      '127.0.0.1',
      '127.255.255.254',
      '::1',
      '[::1]',
      '0:0:0:0:0:0:0:1',
      '::1%lo0',
      '::ffff:127.0.0.1',
      '[::ffff:127.0.0.1]',
      '::ffff:7f00:1',
      '[::ffff:7f00:1]',
      '::ffff:7fff:fffe',
      '0:0:0:0:0:ffff:7f00:1',
    ]) {
      expect(isLoopbackHost(local), local).toBe(true);
    }
    for (const remote of [
      '::ffff:192.0.2.1',
      '[::ffff:192.0.2.1]',
      '::ffff:c000:201',
      '192.0.2.1',
      '2001:db8::1',
      'cloudcode-pa.googleapis.com',
    ]) {
      expect(isLoopbackHost(remote), remote).toBe(false);
    }
  });

  it('T-431: HTTP CONNECT 504 tags ProxyError with ETIMEDOUT while CONNECT 502 does not', async () => {
    const startResponder = async (statusLine: string) => {
      const s = net.createServer((sock) => {
        sock.once('data', () => sock.end(`HTTP/1.1 ${statusLine}\r\nContent-Length: 0\r\n\r\n`));
        sock.on('error', () => undefined);
      });
      await new Promise<void>((r) => s.listen(0, '127.0.0.1', r));
      return { server: s, port: (s.address() as net.AddressInfo).port };
    };
    const p504 = await startResponder('504 Gateway Timeout');
    const p502 = await startResponder('502 Bad Gateway');
    try {
      await expect(openTunnel({ kind: 'http', host: '127.0.0.1', port: p504.port }, 'remote.example.invalid', 443)).rejects.toMatchObject({
        name: 'ProxyError',
        code: 'ETIMEDOUT',
      });
      const err502 = await openTunnel({ kind: 'http', host: '127.0.0.1', port: p502.port }, 'remote.example.invalid', 443).catch((e) => e);
      expect(err502).toMatchObject({ name: 'ProxyError' });
      expect((err502 as { code?: string }).code).toBeUndefined();
    } finally {
      p504.server.close();
      p502.server.close();
    }
  });
});
