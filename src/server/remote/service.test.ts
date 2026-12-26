/**
 * RemoteService as part of a real server (T-034): the setup read from remote.json and picked up while running, the
 * checks of the section (the channel, the domain, the certificate, CAA, the whole way), the PC routes of the NameSilo key
 * and the certificate, separate proxy and TLS listeners, a part that does not load.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { WebSocket } from 'ws';
import type { CaaRecord, CertInfo, DnsProviderId, ErrorResponse, NotifyResponse, PushPayload, PushSubscriptionJson, RemoteStatus, ServerMessage } from '../../shared/api.js';
import type { RunSelfResult } from '../../shared/self.js';
import { WS_CLOSE_UNPAIRED } from '../../shared/api.js';
import { DONE_MARKER_RE } from '../../shared/schema.js';
import type { Runner } from '../runner.js';
import { startServer, type RunningServer } from '../serve.js';
import { testTlsCert } from './cert-testkit.js';
import { RemoteService, hostIs, vpsSshPort, type CertPart, type PushPart, type UdpPart } from './service.js';
import type { CaaResult, PathResult } from './status.js';

const { cert: CERT, key: KEY } = testTlsCert(['qed.test', 'localhost']);
const DOMAIN = 'qed.test';

class FakeCert extends EventEmitter implements CertPart {
  state: CertInfo = { state: 'valid', not_after: '2126-09-29T20:04:48.000Z', renew_at: null, step: null, problem: null };
  dnsKey = true;
  renews = 0;
  started = 0;
  stopped = 0;
  dnsCalls = 0;
  keys: string[] = [];
  /** the provider of every setDnsKey (undefined — none was given) */
  providers: Array<DnsProviderId | undefined> = [];
  /** absent — a part of the time before T-186 that does not say whose key it keeps */
  dnsProvider?: () => DnsProviderId | null;
  setDnsKeyImpl: (key: string) => Promise<void> = async (key) => {
    this.keys.push(key);
    this.dnsKey = true;
  };
  dnsAnswer: { state: 'ok' | 'fail' | 'wait'; addresses: string[] } = { state: 'ok', addresses: ['203.0.113.5'] };
  caaAnswer: CaaResult = 'ok';
  info(): CertInfo {
    return this.state;
  }
  tls(): { cert: string; key: string } | null {
    return { cert: CERT, key: KEY };
  }
  hasDnsKey(): boolean {
    return this.dnsKey;
  }
  setDnsKey(key: string, provider?: DnsProviderId): Promise<void> {
    this.providers.push(provider);
    return this.setDnsKeyImpl(key);
  }
  forgetDnsKey(): void {
    this.dnsKey = false;
  }
  caaRecords(): CaaRecord[] {
    return [{ host: '', flags: 0, tag: 'issue', value: 'letsencrypt.org; accounturi=https://acme.test/acct/1; validationmethods=dns-01' }];
  }
  async verifyDns() {
    this.dnsCalls++;
    return this.dnsAnswer;
  }
  async verifyCaa(): Promise<CaaResult> {
    return this.caaAnswer;
  }
  async renewNow(): Promise<void> {
    this.renews++;
  }
  start(): void {
    this.started++;
  }
  stop(): void {
    this.stopped++;
  }
}

interface FakeRunner extends Runner {
  calls: string[][];
  answer: (args: string[]) => RunSelfResult | Promise<RunSelfResult>;
}

function fakeRunner(): FakeRunner {
  const r: FakeRunner = {
    calls: [],
    answer: () => ({ code: 2, stdout: '', stderr: 'не в этом тесте' }),
    run: async (args) => {
      r.calls.push(args);
      return r.answer(args);
    },
  };
  return r;
}

const opened: Array<{ srv: RunningServer; home: string }> = [];
afterEach(async () => {
  for (const o of opened.splice(0)) {
    await o.srv.close();
    fs.rmSync(o.home, { recursive: true, force: true });
  }
});

function setupFile(home: string): string {
  return path.join(home, 'remote', 'remote.json');
}

function writeSetup(home: string, o: { https?: boolean; udp?: boolean; listen?: number } = {}): void {
  fs.mkdirSync(path.join(home, 'remote'), { recursive: true });
  const https = o.https === false ? {} : { https: { domain: DOMAIN, zone: DOMAIN, listen: o.listen ?? 42443 } };
  // the way `qed remote vps` writes it: a temp file renamed over the old one
  const tmp = `${setupFile(home)}.tmp-test`;
  fs.writeFileSync(tmp, JSON.stringify({ host: '203.0.113.5', udp: o.udp, hostKey: 'ssh-ed25519 AAAA', ...https }));
  fs.renameSync(tmp, setupFile(home));
}

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const port = (s.address() as net.AddressInfo).port;
      s.close(() => resolve(port));
    });
  });
}

/** Nobody listens on the port (it can be taken). */
async function portFree(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const s = net.createServer();
    s.once('error', () => resolve(false));
    s.listen(port, '127.0.0.1', () => s.close(() => resolve(true)));
  });
}

function writeTunnel(home: string, state: string, pid = process.pid): void {
  fs.mkdirSync(path.join(home, 'remote'), { recursive: true });
  fs.writeFileSync(path.join(home, 'remote', 'tunnel.state'), JSON.stringify({ state, since: new Date().toISOString(), reason: state === 'up' ? '' : 'VPS не отвечает', attention: false, pid }));
}

async function serve(o: {
  setup?: Parameters<typeof writeSetup>[1] | null;
  cert?: FakeCert | (() => never);
  ping?: (domain: string, n: string) => Promise<PathResult>;
  runner?: FakeRunner;
  /** the listener on remote.json's port instead of any free one */
  filePort?: boolean;
  settleMs?: number;
  /** the push part (default: every send «ok», key 'K') */
  push?: PushPart;
  /** the channel over UDP (default: none) */
  udp?: UdpPart;
}): Promise<{
  srv: RunningServer;
  remote: RemoteService;
  home: string;
  logs: string[];
  cert: FakeCert;
  runner: FakeRunner;
  pings: Array<{ domain: string; n: string }>;
  makes: { cert: number; notifiers: number; notifierStops: number };
}> {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-доступ-'));
  if (o.setup !== null) writeSetup(home, o.setup);
  const logs: string[] = [];
  const cert = o.cert instanceof FakeCert || !o.cert ? (o.cert ?? new FakeCert()) : new FakeCert();
  const pings: Array<{ domain: string; n: string; via?: { host: string; port: number } }> = [];
  const makes = { cert: 0, notifiers: 0, notifierStops: 0 };
  const runner = o.runner ?? fakeRunner();
  const remote = new RemoteService({
    env: { QED_HOME: home },
    log: (l) => void logs.push(l),
    cert: () => {
      makes.cert++;
      if (typeof o.cert === 'function') return o.cert();
      return cert;
    },
    push: () => o.push ?? { publicKey: () => 'K', send: async () => 'ok' },
    notifier: () => {
      makes.notifiers++;
      return () => void makes.notifierStops++;
    },
    ping: async (domain, n, _timeoutMs, via) => {
      pings.push({ domain, n, ...(via ? { via } : {}) });
      return o.ping ? o.ping(domain, n) : { ok: true };
    },
    ...(o.filePort ? {} : { listen: 0 }),
    udp: o.udp ?? null,
    // only the watcher of the folder may notice a change within a test
    configEveryMs: 60_000,
    tunnelEveryMs: 50,
    ...(o.settleMs !== undefined ? { settleMs: o.settleMs } : {}),
  });
  const srv = await startServer({
    root: null,
    port: 0,
    runner,
    staticDir: null,
    recentFile: path.join(home, 'recent.json'),
    settingsFile: path.join(home, 'settings.json'),
    log: (l) => void logs.push(l),
    watch: false,
    remote,
  });
  opened.push({ srv, home });
  return { srv, remote, home, logs, cert, runner, pings, makes };
}

async function pc<T = unknown>(base: string, method: string, p: string, body?: unknown): Promise<{ status: number; body: T }> {
  const res = await fetch(base + p, { method, headers: body === undefined ? {} : { 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  return { status: res.status, body: (text ? JSON.parse(text) : null) as T };
}

async function until(check: () => boolean | Promise<boolean>, ms = 5_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error('не дождался');
}

const check = (st: RemoteStatus, kind: string) => st.checks.find((c) => c.kind === kind)!;

describe('connections through a separate proxy or TLS listener', () => {
  const host = 'qed.test:8443';
  const public_url = 'https://' + host;
  const proxy = { mode: 'reverse-proxy', public_url };
  async function configure(s: Awaited<ReturnType<typeof serve>>, fields: object) {
    fs.mkdirSync(path.dirname(setupFile(s.home)), { recursive: true });
    fs.writeFileSync(setupFile(s.home), JSON.stringify(fields));
    return s.remote.checkNow();
  }
  async function request(port: number, headers: Record<string, string> = {}, url = '/api/me', method = 'GET', tls = false) {
    return new Promise<number>((resolve, reject) => {
      const client = tls ? https : http;
      const req = client.request({ hostname: '127.0.0.1', port, path: url, method, headers: { host, ...headers },
        ...(tls ? { ca: CERT, servername: DOMAIN } : {}), agent: false }, (res) => {
        res.resume();
        resolve(res.statusCode!);
      });
      req.on('error', reject);
      req.end();
    });
  }

  it('never promotes a proxy to the PC, verifies Host with port, origin and device for HTTP and WebSocket', async () => {
    const s = await serve({ setup: null });
    const status = await configure(s, proxy);
    expect(status).toMatchObject({ mode: 'reverse-proxy', url: public_url, dns_key: false, dns_provider: null });
    expect(s.makes.cert).toBe(0);
    const port = s.remote.listenerPort()!;
    expect(port).toBeGreaterThan(0);
    for (const header of ['forwarded', 'x-forwarded-host', 'x-forwarded-proto', 'cf-connecting-ip', 'x-real-ip'])
      expect((await fetch(s.srv.url + '/api/me', { headers: { [header]: 'localhost' } })).status).toBe(403);
    expect(await request(port, { 'x-forwarded-for': '127.0.0.1', 'x-forwarded-host': 'localhost' })).toBe(401);
    for (const wrong of ['localhost', 'qed.test', 'qed.test:443', 'alias.test:8443']) {
      expect(await request(port, { host: wrong, 'x-forwarded-host': host })).toBe(421);
    }
    expect(await request(port, { origin: 'https://qed.test' })).toBe(403);
    const pairing = s.remote.startPairing().pairing!;
    expect(pairing.url).toContain(public_url + '/');
    const claim = s.remote.devices.claim(pairing.code, 'Browser');
    const device = s.remote.devices.decide(s.remote.status().pairing!.requests[0].id, true)!;
    const cookie = s.remote.devices.pairStatus(claim.request).setCookie!.split(';')[0];
    const headers = { host, cookie, origin: public_url };
    expect(await request(port, headers)).toBe(200);
    expect(device.permissions).toEqual({ board: true, files: false, commands: false, settings: false });
    const route = '/api/remote/devices/' + device.id;
    for (const p of ['/api/settings', route]) expect(await request(port, headers, p, 'PATCH')).toBe(403);
    for (const patch of [{}, { board: 1 }, { commands: 'yes' }, { settings: 'yes' }, { files: true, admin: true }])
      expect((await pc(s.srv.url, 'PATCH', route, patch)).status).toBe(400);
    expect((await pc(s.srv.url, 'PATCH', route, { settings: true })).status).toBe(200);
    expect(s.remote.devices.get(device.id)?.permissions).toEqual({ board: true, files: false, commands: false, settings: true });
    expect((await pc(s.srv.url, 'PATCH', route, { settings: false })).status).toBe(200);
    expect(() => s.remote.devices.issueAgentInstall(device.id, 'windows')).toThrow();
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, { headers });
    await new Promise<void>((resolve, reject) => ws.once('open', resolve).once('error', reject));
    const closed = new Promise<number>((resolve) => ws.once('close', resolve));
    expect((await pc(s.srv.url, 'PATCH', route, { files: true })).status).toBe(200);
    const token = s.remote.devices.issueAgentInstall(device.id, 'windows').token;
    expect((await pc(s.srv.url, 'PATCH', route, { board: false })).status).toBe(200);
    expect(await closed).toBe(WS_CLOSE_UNPAIRED);
    expect(s.remote.devices.takeAgentInstall(token)).toBeNull();
    expect(await request(port, headers)).toBe(401);
    expect(s.remote.devices.get(device.id)?.permissions).toEqual({ board: false, files: true, commands: false, settings: false });
    await configure(s, { ...proxy, public_url: 'http://invalid.test' });
    expect(s.remote.listenerPort()).toBeNull();
  });

  it('checks a supplied certificate, stops TLS on a broken key and recovers after replacement without ACME', async () => {
    const s = await serve({ setup: null });
    const cert = path.join(s.home, 'leaf.pem');
    const key = path.join(s.home, 'key.pem');
    fs.writeFileSync(cert, CERT);
    fs.writeFileSync(key, KEY);
    const config = { mode: 'byo-tls', public_url, key, cert };
    const status = await configure(s, config);
    expect(status).toMatchObject({ mode: 'byo-tls', cert: { state: 'valid' } });
    expect(JSON.stringify(status)).not.toContain(key);
    expect(s.makes.cert).toBe(0);
    const port = s.remote.listenerPort()!;
    const connect = () => request(port, {}, '/api/me', 'GET', true);
    expect(await connect()).toBe(401);
    fs.writeFileSync(key, 'invalid');
    expect((await s.remote.checkNow()).cert.state).toBe('failed');
    await expect(connect()).rejects.toThrow();
    fs.writeFileSync(key, KEY);
    expect((await s.remote.checkNow()).cert.state).toBe('valid');
    expect(await connect()).toBe(401);
    expect((await configure(s, { ...config, public_url: 'https://other.example.org' })).cert.state).toBe('failed');
  });

  it('does not start an available UDP client without explicit consent', async () => {
    const calls: string[] = [];
    const udp: UdpPart = { start: () => void calls.push('start'), stop: () => void calls.push('stop'), selfCheckPort: () => null };
    const s = await serve({ udp });
    await s.remote.checkNow();
    await configure(s, { ...proxy, udp: true });
    expect(calls).toEqual([]);
  });
});

describe('the setup', () => {
  it('not set up: five checks, only the channel real; no listener, no certificate; pairing and the key refused with what to do', async () => {
    const s = await serve({ setup: null });
    const st = await pc<RemoteStatus>(s.srv.url, 'GET', '/api/remote');
    expect(st.status).toBe(200);
    expect(st.body).toMatchObject({ configured: false, url: null, domain: null, zone: null, dns_key: false, caa: [], devices: [], pairing: null, mode: 'local' });
    expect(st.body.checks.map((c) => c.kind)).toEqual(['tunnel', 'dns', 'cert', 'caa', 'path']);
    expect(check(st.body, 'tunnel')).toMatchObject({ state: 'off', text: 'Канал до VPS: выключен' });
    expect(s.makes.cert).toBe(0);
    expect(s.remote.listenerPort()).toBeNull();
    for (const [method, p, body] of [
      ['POST', '/api/remote/pairing', undefined],
      ['PUT', '/api/remote/dns-key', { provider: 'namesilo', key: 'abcdef123456' }],
      ['POST', '/api/remote/cert', undefined],
    ] as const) {
      const r = await pc<ErrorResponse>(s.srv.url, method, p, body);
      expect(r.status, p).toBe(409);
      expect(r.body.error).toMatch(/доступ с других устройств не настроен → выбери способ входа на ПК \(qed serve --help\)/);
    }
    expect((await pc<{ remote_url: string | null }>(s.srv.url, 'GET', '/api/me')).body.remote_url).toBeNull();
    expect(s.logs.some((l) => l.includes('вход с других устройств'))).toBe(false); // nothing to say about what is not set up
  });

  it('`qed remote vps` while the server runs: GET /api/remote picks the setup up; the `https` part gone → the listener goes', async () => {
    const s = await serve({ setup: null });
    const pcWs = new WebSocket(`${s.srv.url.replace('http', 'ws')}/ws`);
    const seen: ServerMessage[] = [];
    pcWs.on('message', (d) => seen.push(JSON.parse(d.toString()) as ServerMessage));
    await new Promise((r) => pcWs.once('open', r));
    writeSetup(s.home);
    await pc(s.srv.url, 'GET', '/api/remote');
    await until(() => (s.remote.listenerPort() ?? 0) > 0);
    const st = await pc<RemoteStatus>(s.srv.url, 'GET', '/api/remote');
    expect(st.body).toMatchObject({ configured: true, url: `https://${DOMAIN}`, domain: DOMAIN, zone: DOMAIN });
    expect((await pc<{ remote_url: string | null }>(s.srv.url, 'GET', '/api/me')).body.remote_url).toBe(`https://${DOMAIN}`);
    await until(() => seen.some((m) => m.type === 'remote' && m.remote.configured));
    writeSetup(s.home, { https: false });
    await pc(s.srv.url, 'GET', '/api/remote');
    await until(() => s.remote.listenerPort() === null);
    expect((await pc<RemoteStatus>(s.srv.url, 'GET', '/api/remote')).body.configured).toBe(false);
    expect(s.logs).toContain('вход с других устройств выключен: в remote.json больше нет адреса');
    pcWs.close();
  });

  it('a part that does not load costs the access, never the board; the status says why', async () => {
    const s = await serve({
      cert: () => {
        throw new Error('модуль сертификата не загрузился');
      },
    });
    const st = await pc<RemoteStatus>(s.srv.url, 'GET', '/api/remote');
    expect(check(st.body, 'path')).toMatchObject({ state: 'fail', text: 'Вход снаружи: не запущен — модуль сертификата не загрузился', hint: 'перезапусти QED' });
    expect(s.logs).toContain('вход с других устройств не запущен: модуль сертификата не загрузился');
    expect((await pc(s.srv.url, 'GET', '/api/state')).status).toBe(200);
    expect((await pc<ErrorResponse>(s.srv.url, 'POST', '/api/remote/pairing')).status).toBe(409);
  });
});

describe('the setup changes while the server runs: the folder is watched', () => {
  it('remote.json in a folder that did not exist yet: picked up without a request and without the 30 s look', async () => {
    const s = await serve({ setup: null });
    expect(fs.existsSync(path.join(s.home, 'remote'))).toBe(false);
    writeSetup(s.home);
    await until(() => (s.remote.listenerPort() ?? 0) > 0);
    expect(s.cert.started).toBe(1);
    expect(s.makes.notifiers).toBe(1);
  });

  it('another port → the listener moves there; the `https` part gone → the port is let go, the certificate and the notifications stop', async () => {
    const p1 = await freePort();
    const s = await serve({ setup: { listen: p1 }, filePort: true });
    expect(s.remote.listenerPort()).toBe(p1);
    // Pick p2 while p1 is still bound so the OS cannot recycle p1 as p2 (WATCH_DEBOUNCE_MS = 500 ms skipped if p2 === p1).
    const p2 = await freePort();
    expect(p2).not.toBe(p1);
    writeSetup(s.home, { listen: p2 });
    await until(() => s.remote.listenerPort() === p2);
    expect(await portFree(p1)).toBe(true);
    expect([s.cert.stopped, s.makes.notifierStops, s.cert.started, s.makes.notifiers]).toEqual([1, 1, 2, 2]);
    writeSetup(s.home, { https: false });
    await until(() => s.remote.listenerPort() === null);
    expect(await portFree(p2)).toBe(true);
    expect([s.cert.stopped, s.makes.notifierStops]).toEqual([2, 2]);
    expect((await pc<RemoteStatus>(s.srv.url, 'GET', '/api/remote')).body.configured).toBe(false);
  });

  it('a step of an issuing changes only the section; another state of the certificate runs the checks again', async () => {
    const s = await serve({ settleMs: 50 });
    await until(() => s.cert.dnsCalls === 1); // the first checks once the port is taken
    await new Promise((r) => setTimeout(r, 200));
    expect(s.cert.dnsCalls).toBe(1);
    s.cert.state = { ...s.cert.state, state: 'renewing', step: 'ставлю запись в DNS' };
    s.cert.emit('change');
    await until(() => s.cert.dnsCalls === 2);
    for (let i = 1; i <= 5; i++) {
      s.cert.state = { ...s.cert.state, step: `жду, пока NameSilo опубликует запись — шаг ${i}` };
      s.cert.emit('change');
      await new Promise((r) => setTimeout(r, 20));
    }
    await new Promise((r) => setTimeout(r, 300));
    expect(s.cert.dnsCalls).toBe(2);
    expect(check((await pc<RemoteStatus>(s.srv.url, 'GET', '/api/remote')).body, 'cert').text).toMatch(/шаг 5$/);
    s.cert.state = { ...s.cert.state, state: 'valid', step: null };
    s.cert.emit('change');
    await until(() => s.cert.dnsCalls === 3);
  });
});

describe('checks', () => {
  it('the channel up, the domain on the VPS, a certificate → the whole way is tried through the internet with a random n', async () => {
    const s = await serve({});
    writeTunnel(s.home, 'up');
    const st = await pc<RemoteStatus>(s.srv.url, 'POST', '/api/remote/check');
    expect(st.status).toBe(200);
    expect(st.body.checks.map((c) => [c.kind, c.state])).toEqual([
      ['tunnel', 'ok'],
      ['dns', 'ok'],
      ['cert', 'ok'],
      ['caa', 'ok'],
      ['path', 'ok'],
    ]);
    expect(check(st.body, 'path').text).toBe(`Вход снаружи: https://${DOMAIN} открывается`);
    expect(s.pings.at(-1)!.domain).toBe(DOMAIN);
    expect(s.pings.at(-1)!.n).toMatch(/^[A-Za-z0-9_-]{16}$/);
    const n1 = s.pings.at(-1)!.n;
    await pc(s.srv.url, 'POST', '/api/remote/check');
    expect(s.pings.at(-1)!.n).not.toBe(n1);
    for (const c of st.body.checks) expect(`${c.text} ${c.hint}`).not.toMatch(DONE_MARKER_RE);
  });

  it('T-236: the channel over UDP — the way is tried through its forward to the VPS 443, a failure says so; the client is started and left running', async () => {
    let port: number | null = 42144;
    let answer: PathResult = { ok: true };
    const calls: string[] = [];
    const udp: UdpPart = { start: () => void calls.push('start'), stop: () => void calls.push('stop'), selfCheckPort: () => port };
    const s = await serve({ setup: { udp: true }, udp, ping: async () => answer });
    expect(calls).toEqual(['start']);
    writeTunnel(s.home, 'up');
    await pc(s.srv.url, 'POST', '/api/remote/check');
    expect(s.pings.at(-1)).toMatchObject({ domain: DOMAIN, via: { host: '127.0.0.1', port: 42144 } });
    answer = { ok: false, reason: 'нет ответа за 10 с' };
    const st = (await pc<RemoteStatus>(s.srv.url, 'POST', '/api/remote/check')).body;
    expect(check(st, 'path').text).toBe('Вход снаружи: не работает — через канал по UDP: нет ответа за 10 с');
    // no UDP forward to 443 → straight through the internet, as before
    port = null;
    answer = { ok: true };
    await pc(s.srv.url, 'POST', '/api/remote/check');
    expect(s.pings.at(-1)!.via).toBeUndefined();
    await s.remote.stop();
    expect(calls).toEqual(['start', 'stop']);
  });

  it('T-236: the VPS SSH port of remote.json, 22 without one', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-udp-port-'));
    try {
      const env = { QED_HOME: home };
      expect(vpsSshPort(env)).toBe(22);
      fs.mkdirSync(path.join(home, 'remote'), { recursive: true });
      fs.writeFileSync(path.join(home, 'remote', 'remote.json'), '\uFEFF' + JSON.stringify({ host: '203.0.113.5', port: 2222 }), 'utf8');
      expect(vpsSshPort(env)).toBe(2222);
      fs.writeFileSync(path.join(home, 'remote', 'remote.json'), JSON.stringify({ host: '203.0.113.5', port: 'x' }), 'utf8');
      expect(vpsSshPort(env)).toBe(22);
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it('a failed way says why; the channel down → the way is not tried; DNS elsewhere and no CAA say what to do', async () => {
    let answer: PathResult = { ok: false, reason: 'соединение оборвалось — маршрут на VPS или канал до ПК не пропускает' };
    const s = await serve({ ping: async () => answer });
    writeTunnel(s.home, 'up');
    let st = (await pc<RemoteStatus>(s.srv.url, 'POST', '/api/remote/check')).body;
    expect(check(st, 'path')).toMatchObject({ state: 'fail', text: 'Вход снаружи: не работает — соединение оборвалось — маршрут на VPS или канал до ПК не пропускает' });
    expect(s.logs.filter((l) => l.startsWith('вход снаружи не работает'))).toHaveLength(1);
    await pc(s.srv.url, 'POST', '/api/remote/check');
    expect(s.logs.filter((l) => l.startsWith('вход снаружи не работает'))).toHaveLength(1); // the same reason again: no new line
    answer = { ok: true };
    await pc(s.srv.url, 'POST', '/api/remote/check');
    expect(s.logs).toContain('вход снаружи снова работает');
    // the channel goes down: the way is off at once, nothing tried
    writeTunnel(s.home, 'waiting');
    const before = s.pings.length;
    st = (await pc<RemoteStatus>(s.srv.url, 'POST', '/api/remote/check')).body;
    expect(check(st, 'tunnel')).toMatchObject({ state: 'warn', text: 'Канал до VPS: нет связи — VPS не отвечает' });
    expect(check(st, 'path').state).toBe('off');
    expect(s.pings.length).toBe(before);
    s.cert.dnsAnswer = { state: 'fail', addresses: ['198.51.100.7'] };
    s.cert.caaAnswer = 'missing';
    writeTunnel(s.home, 'up');
    st = (await pc<RemoteStatus>(s.srv.url, 'POST', '/api/remote/check')).body;
    expect(check(st, 'dns')).toMatchObject({ state: 'fail', text: `Адрес: ${DOMAIN} ведёт не на VPS, а на 198.51.100.7` });
    expect(check(st, 'caa')).toMatchObject({ state: 'warn', hint: 'добавь в DNS домена две записи CAA — они ниже' });
    expect(check(st, 'path').state).toBe('off');
    // a tunnel.state of a process that is gone
    writeTunnel(s.home, 'up', 999_999_999);
    expect(check((await pc<RemoteStatus>(s.srv.url, 'GET', '/api/remote')).body, 'tunnel').state).toBe('off');
  });

  it('the channel coming up is noticed on its own: the boards on the PC get the new status over WS', async () => {
    const s = await serve({});
    const pcWs = new WebSocket(`${s.srv.url.replace('http', 'ws')}/ws`);
    const seen: ServerMessage[] = [];
    pcWs.on('message', (d) => seen.push(JSON.parse(d.toString()) as ServerMessage));
    await new Promise((r) => pcWs.once('open', r));
    writeTunnel(s.home, 'up');
    await until(() => seen.some((m) => m.type === 'remote' && m.remote.checks[0].state === 'ok'));
    pcWs.close();
  });
});

describe('the NameSilo key and the certificate', () => {
  it('a refused key comes back with the reason, never with the key; a kept one gives the status; forgetting it stops «Получить сейчас»', async () => {
    const s = await serve({});
    const key = 'a1b2c3d4e5f6a7b8c9d0e1f2';
    s.cert.setDnsKeyImpl = async (k) => {
      throw new Error(`NameSilo не принял ключ ${k}: неверный ключ`);
    };
    const refused = await pc<ErrorResponse>(s.srv.url, 'PUT', '/api/remote/dns-key', { key, provider: 'namesilo' });
    expect(refused.status).toBe(400);
    expect(refused.body.error).toBe('NameSilo не принял ключ …: неверный ключ');
    expect((await pc(s.srv.url, 'PUT', '/api/remote/dns-key', { key: 'с пробелом внутри' })).status).toBe(400);
    expect((await pc(s.srv.url, 'PUT', '/api/remote/dns-key', {})).status).toBe(400);
    s.cert.setDnsKeyImpl = async (k) => {
      s.cert.keys.push(k);
    };
    const kept = await pc<RemoteStatus>(s.srv.url, 'PUT', '/api/remote/dns-key', { key: ` ${key} `, provider: 'namesilo' });
    expect(kept.status).toBe(200);
    expect(s.cert.keys).toEqual([key]);
    expect(s.logs.join('\n')).not.toContain(key);
    const forgot = await pc<RemoteStatus>(s.srv.url, 'DELETE', '/api/remote/dns-key');
    expect(forgot.body.dns_key).toBe(false);
    const renew = await pc<ErrorResponse>(s.srv.url, 'POST', '/api/remote/cert');
    expect(renew.status).toBe(409);
    expect(renew.body.error).toMatch(/сначала сохрани ключ NameSilo/);
    s.cert.dnsKey = true;
    expect((await pc(s.srv.url, 'POST', '/api/remote/cert')).status).toBe(200);
    await until(() => s.cert.renews === 1);
  });
});

describe('the key of the registrar (T-186)', () => {
  it('a failed DELETE reports an error, never a successful removal or a secret', async () => {
    const s = await serve({});
    s.cert.dnsProvider = () => 'cloudflare';
    const original = s.cert.forgetDnsKey.bind(s.cert);
    s.cert.forgetDnsKey = () => { throw new Error('EPERM: secret-key'); };
    const refusal = await pc<ErrorResponse>(s.srv.url, 'DELETE', '/api/remote/dns-key');
    expect(refusal.status).toBe(500);
    expect(refusal.body.error).toMatch(/не удалён.*повтори удаление/);
    expect(refusal.body.error).not.toContain('secret-key');
    expect(s.logs.join(' ')).not.toContain('ключ Cloudflare удалён');
    expect((await pc<RemoteStatus>(s.srv.url, 'GET', '/api/remote')).body).toMatchObject({ dns_key: true, dns_provider: 'cloudflare' });
    s.cert.forgetDnsKey = original;
    expect((await pc<RemoteStatus>(s.srv.url, 'DELETE', '/api/remote/dns-key')).body.dns_key).toBe(false);
  });

  it('the registrar comes with the key: no provider or an unknown one — 400; the status says whose key it is', async () => {
    const s = await serve({});
    const token = 'cf_Tok3n_0123456789abcdefghijABCDEFGHIJ';
    expect((await pc<RemoteStatus>(s.srv.url, 'GET', '/api/remote')).body.dns_provider).toBeNull();
    expect((await pc(s.srv.url, 'PUT', '/api/remote/dns-key', { key: token })).status).toBe(400);
    const unknown = await pc<ErrorResponse>(s.srv.url, 'PUT', '/api/remote/dns-key', { key: token, provider: 'godaddy' });
    expect(unknown.status).toBe(400);
    expect(unknown.body.error).toBe('такого регистратора QED не знает → выбери NameSilo или Cloudflare');
    const shape = await pc<ErrorResponse>(s.srv.url, 'PUT', '/api/remote/dns-key', { key: 'two words', provider: 'cloudflare' });
    expect(shape.body.error).toBe('ключ Cloudflare не того вида → скопируй его целиком: Cloudflare → My Profile → API Tokens → Create Token → шаблон «Edit zone DNS»');
    expect(s.cert.providers).toEqual([]);

    s.cert.dnsProvider = () => 'cloudflare';
    const kept = await pc<RemoteStatus>(s.srv.url, 'PUT', '/api/remote/dns-key', { key: token, provider: 'cloudflare' });
    expect(kept.status).toBe(200);
    expect(kept.body).toMatchObject({ dns_key: true, dns_provider: 'cloudflare' });
    await pc(s.srv.url, 'PUT', '/api/remote/dns-key', { key: 'a1b2c3d4e5f6a7b8c9d0e1f2', provider: 'namesilo' });
    expect(s.cert.providers).toEqual(['cloudflare', 'namesilo']);

    s.cert.setDnsKeyImpl = async () => {
      throw new Error('');
    };
    expect((await pc<ErrorResponse>(s.srv.url, 'PUT', '/api/remote/dns-key', { key: token, provider: 'cloudflare' })).body.error).toBe('ключ Cloudflare не принят');
    const forgot = await pc<RemoteStatus>(s.srv.url, 'DELETE', '/api/remote/dns-key');
    expect(forgot.body).toMatchObject({ dns_key: false, dns_provider: null });
    expect(s.logs).toContain('ключ Cloudflare удалён с ПК');
    expect(s.logs.join('\n')).not.toContain(token);
    const renew = await pc<ErrorResponse>(s.srv.url, 'POST', '/api/remote/cert');
    expect(renew.body.error).toBe('сертификат не запрошен: сначала сохрани ключ NameSilo или Cloudflare — без него сертификат не получить');
  });

  it('the CAA records reach the board only while the person has to add or fix them; the hint names the registrar', async () => {
    const s = await serve({});
    s.cert.dnsProvider = () => 'cloudflare';
    const cases: Array<[CaaResult, number]> = [
      ['ok', 0],
      ['wait', 0],
      ['cloudflare', 0],
      ['unknown', 0],
      ['missing', 1],
      ['wrong', 1],
    ];
    for (const [answer, shown] of cases) {
      s.cert.caaAnswer = answer;
      const st = (await pc<RemoteStatus>(s.srv.url, 'POST', '/api/remote/check')).body;
      expect(st.caa.length, answer).toBe(shown);
      if (answer === 'missing') expect(check(st, 'caa').hint).toBe('добавь в Cloudflare две записи CAA — они ниже');
      if (answer === 'cloudflare') expect(check(st, 'caa').text).toMatch(/^Защита адреса: Cloudflare добавил свои записи CAA/);
    }
  });
});

describe('сообщение Claude на телефон (T-201, POST /api/notify)', () => {
  const sub = (n: string): PushSubscriptionJson => ({
    endpoint: `https://push.example.net/wpush/${n}`,
    keys: { p256dh: Buffer.concat([Buffer.from([4]), Buffer.alloc(64, 1)]).toString('base64url'), auth: Buffer.alloc(16, 2).toString('base64url') },
  });
  /** devices.json with these devices subscribed; resolves once the registry has read it (it looks at most once a second) */
  async function writeDevices(s: { home: string; remote: RemoteService }, names: string[]): Promise<void> {
    const devices = names.map((n, i) => ({ id: `device-${n}`, name: n, secret_sha256: String(i).repeat(64).slice(0, 64), added: '2026-11-06T10:00:00.000Z', push: sub(n), push_key: 'K' }));
    fs.writeFileSync(path.join(s.home, 'remote', 'devices.json'), JSON.stringify({ version: 1, devices }));
    await until(() => s.remote.devices.pushTargets().length === names.length);
  }
  function capture(answer: (endpoint: string) => 'ok' | 'gone' | 'failed' = () => 'ok') {
    const sent: Array<{ device: string; payload: PushPayload; opts: unknown }> = [];
    const push: PushPart = {
      publicKey: () => 'K',
      send: async (s, payload, opts) => {
        sent.push({ device: s.endpoint.split('/').pop()!, payload, opts });
        return answer(s.endpoint);
      },
    };
    return { push, sent };
  }

  it('уходит на каждое устройство с подпиской, срочно, 6 ч; у каждого сообщения своя метка; ответ — сколько приняли и текст', async () => {
    const c = capture();
    const s = await serve({ push: c.push });
    await writeDevices(s, ['phone', 'mac']);
    await until(() => s.remote.listenerPort() !== null);
    const r = await pc<NotifyResponse>(s.srv.url, 'POST', '/api/notify', { text: '  тесты прошли:' + String.fromCharCode(10) + '812 из 812  ' });
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ sent: 2, devices: 2, title: 'QED', body: 'Тесты прошли: 812 из 812', cut: false });
    expect(c.sent.map((x) => x.device).sort()).toEqual(['mac', 'phone']);
    expect(c.sent[0].payload).toMatchObject({ title: 'QED', body: 'Тесты прошли: 812 из 812', url: '/' });
    expect(c.sent[0].opts).toMatchObject({ ttl: 6 * 3600, urgency: 'high' });
    const again = await pc<NotifyResponse>(s.srv.url, 'POST', '/api/notify', { text: 'второе' });
    expect(again.status).toBe(200);
    const tags = new Set(c.sent.map((x) => x.payload.tag));
    expect(tags.size).toBe(2); // one message never replaces another on the phone
    expect(s.logs.some((l) => l.startsWith('сообщение агента ушло на 2 из 2 устройств: Тесты прошли'))).toBe(true);
  });

  it('текст — всё тело; кто прислал — коротко в заголовке: номер задачи без названия, чужой проект — его имя; длинный текст режется', async () => {
    const c = capture();
    const s = await serve({ push: c.push });
    await writeDevices(s, ['phone']);
    await until(() => s.remote.listenerPort() !== null);
    const hook = await pc(s.srv.url, 'POST', '/hook', { event: 'user-prompt-submit', session_id: 's-201', task: 'T-201', cwd: s.home, payload: { prompt: '/qed-task T-201' } });
    expect(hook.status).toBe(200);
    const mine = await pc<NotifyResponse>(s.srv.url, 'POST', '/api/notify', { text: 'выложил', session: 's-201' });
    expect(mine.body).toMatchObject({ title: 'T-201', body: 'Выложил' });
    expect(c.sent.at(-1)!.payload).toMatchObject({ title: 'T-201', body: 'Выложил' });
    const other = path.join(s.home, 'shop-api');
    expect((await pc<NotifyResponse>(s.srv.url, 'POST', '/api/notify', { text: 'выложил', repo: other })).body).toMatchObject({ title: 'shop-api', body: 'Выложил' });
    const long = await pc<NotifyResponse>(s.srv.url, 'POST', '/api/notify', { text: 'слово '.repeat(100) });
    expect(long.body.cut).toBe(true);
    expect(long.body.body.length).toBeLessThanOrEqual(200);
    expect(long.body.body.endsWith('…')).toBe(true);
  });

  it('заголовок — кто прислал, коротко: номер задачи, чат, «QED»; чужой проект — его имя впереди', async () => {
    const { notifyTitle } = await import('../app.js');
    expect(notifyTitle({ task: 'T-201', chat: false }, '')).toBe('T-201');
    expect(notifyTitle({ task: null, chat: true }, '')).toBe('Чат без задачи');
    expect(notifyTitle({ task: null }, '')).toBe('QED');
    expect(notifyTitle(null, '')).toBe('QED');
    expect(notifyTitle({ task: 'T-004' }, 'shop-api')).toBe('shop-api · T-004');
    expect(notifyTitle(null, 'shop-api')).toBe('shop-api');
  });

  it('выключено в настройках — 409 с тем, где включить, и без отправки; пустой и слишком длинный текст — 400', async () => {
    const c = capture();
    const s = await serve({ push: c.push });
    await writeDevices(s, ['phone']);
    await until(() => s.remote.listenerPort() !== null);
    const off = await pc<{ settings: { claude_notify: boolean } }>(s.srv.url, 'PATCH', '/api/settings', { claude_notify: false });
    expect(off.body.settings.claude_notify).toBe(false);
    const r = await pc<ErrorResponse>(s.srv.url, 'POST', '/api/notify', { text: 'тесты прошли' });
    expect(r.status).toBe(409);
    expect(r.body.error).toMatch(/выключены в настройках → включить: Настройки → Чаты и лимиты → «Сообщения агента на телефон»/);
    expect(c.sent).toHaveLength(0);
    for (const text of ['', '   ', 'х'.repeat(2001)]) expect((await pc(s.srv.url, 'POST', '/api/notify', { text })).status, JSON.stringify(text.slice(0, 5))).toBe(400);
    expect((await pc(s.srv.url, 'GET', '/api/notify')).status).toBe(405);
  });

  it('вход не настроен или ни одной подписки — 409 с тем, что сделать; служба не приняла ни на одно — 502', async () => {
    const none = await serve({ setup: null });
    const r1 = await pc<ErrorResponse>(none.srv.url, 'POST', '/api/notify', { text: 'тесты прошли' });
    expect(r1.status).toBe(409);
    expect(r1.body.error).toMatch(/не настроен/);

    const c = capture(() => 'failed');
    const s = await serve({ push: c.push });
    await until(() => s.remote.listenerPort() !== null);
    const r2 = await pc<ErrorResponse>(s.srv.url, 'POST', '/api/notify', { text: 'тесты прошли' });
    expect(r2.status).toBe(409);
    expect(r2.body.error).toMatch(/ни на одном устройстве не включены уведомления → на телефоне: Настройки → Это устройство → «Включить»/);
    await writeDevices(s, ['phone']);
    const r3 = await pc<ErrorResponse>(s.srv.url, 'POST', '/api/notify', { text: 'тесты прошли' });
    expect(r3.status).toBe(502);
    expect(r3.body.error).toMatch(/не дошло ни до одного устройства/);
  });
});

describe('qed notify (T-201, notifyPhone)', () => {
  const ENV = ['QED_SESSION', 'CLAUDE_CODE_SESSION_ID'] as const;
  let saved: Record<string, string | undefined> = {};
  let out: string[] = [];
  let orig: typeof console.log;
  beforeEach(() => {
    // this very test may run inside a board's session: its terminal must not name the messages
    saved = Object.fromEntries(ENV.map((k) => [k, process.env[k]]));
    for (const k of ENV) delete process.env[k];
    out = [];
    orig = console.log;
    console.log = (...a: unknown[]) => void out.push(a.join(' '));
  });
  afterEach(() => {
    console.log = orig;
    for (const k of ENV) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  });
  const subOf = (n: string): PushSubscriptionJson => ({
    endpoint: `https://push.example.net/wpush/${n}`,
    keys: { p256dh: Buffer.concat([Buffer.from([4]), Buffer.alloc(64, 1)]).toString('base64url'), auth: Buffer.alloc(16, 2).toString('base64url') },
  });
  async function ready(answer: () => 'ok' | 'failed' = () => 'ok') {
    const bodies: string[] = [];
    const s = await serve({ push: { publicKey: () => 'K', send: async (_sub, payload) => (bodies.push(payload.body), answer()) } });
    fs.writeFileSync(
      path.join(s.home, 'remote', 'devices.json'),
      JSON.stringify({ version: 1, devices: [{ id: 'device-phone', name: 'Android · Chrome', secret_sha256: '0'.repeat(64), added: '2026-11-06T10:00:00.000Z', push: subOf('phone'), push_key: 'K' }] }),
    );
    await until(() => s.remote.listenerPort() !== null && s.remote.devices.pushTargets().length === 1);
    return { s, bodies };
  }

  it('печатает по строке на факт, без слов закрытия; терминал сессии (QED_SESSION) называет задачу; длинный — третья строка', async () => {
    const { notifyPhone } = await import('../client.js');
    const { s, bodies } = await ready();
    const r = await notifyPhone({ text: 'тесты прошли', port: s.srv.port, repo: s.home });
    expect(r).toMatchObject({ sent: 1, devices: 1, title: 'QED', body: 'Тесты прошли', cut: false });
    expect(out).toEqual(['сообщение ушло на телефон (1 устройство)', 'заголовок: QED', 'текст: Тесты прошли']);
    expect(out.join(' ')).not.toMatch(DONE_MARKER_RE);
    await pc(s.srv.url, 'POST', '/hook', { event: 'user-prompt-submit', session_id: 's-201', task: 'T-201', cwd: s.home, payload: { prompt: '/qed-task T-201' } });
    process.env.QED_SESSION = 's-201';
    await notifyPhone({ text: 'выложил', port: s.srv.port, repo: s.home });
    expect(bodies.at(-1)).toBe('Выложил');
    out = [];
    await notifyPhone({ text: 'слово '.repeat(60), port: s.srv.port, json: true });
    expect(JSON.parse(out[0])).toMatchObject({ sent: 1, cut: true });
    out = [];
    await notifyPhone({ text: 'слово '.repeat(60), port: s.srv.port });
    expect(out.at(-1)).toBe('текст длинный — на телефоне он обрезан; важное — в начало');
  });

  it('пусто или выключено — отказ по правилам (код 1) с тем, что сделать; служба не приняла, сервера нет — ошибка окружения (код 2)', async () => {
    const { notifyPhone } = await import('../client.js');
    const { ValidationFailure } = await import('../../cli.js');
    const { s } = await ready(() => 'failed');
    await expect(notifyPhone({ text: '   ', port: s.srv.port })).rejects.toBeInstanceOf(ValidationFailure);
    await expect(notifyPhone({ text: 'тесты прошли', port: s.srv.port })).rejects.toThrow(/не дошло ни до одного устройства/);
    await expect(notifyPhone({ text: 'тесты прошли', port: s.srv.port })).rejects.not.toBeInstanceOf(ValidationFailure);
    await pc(s.srv.url, 'PATCH', '/api/settings', { claude_notify: false });
    const off = notifyPhone({ text: 'тесты прошли', port: s.srv.port });
    await expect(off).rejects.toBeInstanceOf(ValidationFailure);
    await expect(off).rejects.toThrow(/Настройки → Чаты и лимиты → «Сообщения агента на телефон»/);
    const port = await freePort();
    await expect(notifyPhone({ text: 'тесты прошли', port })).rejects.toThrow(/^сервер QED не запущен/);
    expect(out).toEqual([]);
  });

  it('сервер старше команды (404 на адрес) — отказ с тем, что его перезапустить', async () => {
    const { notifyPhone } = await import('../client.js');
    const old = http.createServer((_req, res) => {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'маршрут POST /api/notify не найден' }));
    });
    await new Promise<void>((r) => old.listen(0, '127.0.0.1', () => r()));
    try {
      await expect(notifyPhone({ text: 'тесты прошли', port: (old.address() as net.AddressInfo).port })).rejects.toThrow(/сервер QED старше этой команды → перезапусти сервер QED/);
    } finally {
      await new Promise((r) => old.close(r));
    }
  });
});

describe('helpers', () => {
  it('the Host names the domain, with the HTTPS port; nothing else', () => {
    expect(hostIs('qed.example.com', 'qed.example.com')).toBe(true);
    expect(hostIs('QED.example.com:443', 'qed.example.com')).toBe(true);
    expect(hostIs('qed.example.com.evil.example', 'qed.example.com')).toBe(false);
    expect(hostIs('evil.example', 'qed.example.com')).toBe(false);
    expect(hostIs('qed.example.com:443:1', 'qed.example.com')).toBe(false);
    expect(hostIs(undefined, 'qed.example.com')).toBe(false);
    expect(hostIs('', 'qed.example.com')).toBe(false);
  });
});
