import { sampleLoginUrl } from '../../../test/helpers/urls.js';
import { afterEach, describe, expect, it } from 'vitest';
import net from 'node:net';
import { orRequest } from './openrouter.js';
import { parseProxy, proxyLine, proxyView, withKind, type Proxy } from './proxy.js';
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
});
