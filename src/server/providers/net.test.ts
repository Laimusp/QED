import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import crypto from 'node:crypto';
import fs from 'node:fs';
import https from 'node:https';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import tls from 'node:tls';
import { fakeProxy, type FakeProxy } from '../voice/fakes-testkit.js';
import { testTlsCert } from '../remote/cert-testkit.js';
import { fakeService, type FakeService } from './fakes-testkit.js';
import { ProvidersService } from './service.js';
import { fileKeyStore } from './keys.js';
import { configuredProxy, netRequest, overTls, overTlsGuarded, savedAgentNetwork, savedProxy } from './net.js';
import { launchForProfile } from './launch.js';

describe('one route for model requests and models.dev', () => {
  let home: string;
  let settingsFile: string;
  let service: FakeService;
  let proxy: FakeProxy;
  beforeEach(async () => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-net-'));
    settingsFile = path.join(home, 'settings.json');
    service = await fakeService('anthropic', { prefix: '/anthropic' });
    proxy = await fakeProxy('http');
  });
  afterEach(async () => {
    await proxy.close();
    await service.close();
    fs.rmSync(home, { recursive: true, force: true });
  });

  it('uses the proxy even for a provider with its old switch off, and never starts a parallel direct catalog download', async () => {
    const url = `${service.base}/v1/models`;
    const svc = new ProvidersService({ settingsFile, keys: fileKeyStore(path.join(home, 'keys.json')), env: { QED_HOME: home },
      modelsDevUrl: url, modelsDevWaitMs: 2000, log: () => undefined });
    const set = (port: number) => {
      const raw = fs.existsSync(settingsFile) ? JSON.parse(fs.readFileSync(settingsFile, 'utf8')) : {};
      fs.writeFileSync(settingsFile, JSON.stringify({ ...raw, network: { mode: 'strict-proxy', proxy: `http://127.0.0.1:${port}` } }));
    };
    set(proxy.port);
    const { provider } = await svc.connect({ base_url: service.base, key: service.key, proxy: false });
    await svc.catalog(provider.id, true);
    expect(service.sent.length).toBeGreaterThan(1);
    expect(proxy.tunnels.length).toBeGreaterThanOrEqual(service.sent.length);
    const sent = service.sent.length;
    set(1);
    const fresh = new ProvidersService({ settingsFile, keys: fileKeyStore(path.join(home, 'keys.json')), env: { QED_HOME: path.join(home, 'empty') },
      modelsDevUrl: url, modelsDevWaitMs: 2000, log: () => undefined });
    await expect(fresh.catalog(provider.id, true)).rejects.toThrow();
    expect(service.sent.length).toBe(sent);
  });

  it('fails closed without a usable mandatory proxy, and never retries a cancelled request', async () => {
    fs.writeFileSync(settingsFile, JSON.stringify({ network: { mode: 'strict-proxy' } }));
    expect(() => savedProxy(settingsFile)).toThrow(/прокси/);
    fs.writeFileSync(settingsFile, JSON.stringify({ network: { mode: 'prefer-proxy', proxy: 'http://127.0.0.1:1' } }));
    const r = { url: service.base, proxy: savedProxy(settingsFile), timeoutMs: 2000 };
    await expect(netRequest({ ...r, signal: AbortSignal.abort() })).rejects.toThrow();
    expect(service.sent).toHaveLength(0);
    await expect(netRequest({ ...r, proxy: savedProxy(settingsFile, true) })).rejects.toThrow();
    expect(service.sent).toHaveLength(0);
    await netRequest(r);
    expect(service.sent).toHaveLength(1);
  });

  it('keeps provider proxy working when agents (and even default services) are configured direct in split mode', async () => {
    const docsRuns: Array<{ proxy?: string | null; configuredNetwork?: boolean }> = [];
    const svc = new ProvidersService({
      settingsFile,
      keys: fileKeyStore(path.join(home, 'keys.json')),
      env: { QED_HOME: home },
      modelsDev: async () => null,
      docs: (o) => {
        docsRuns.push({ proxy: o.proxy, configuredNetwork: o.configuredNetwork });
        return { done: Promise.resolve({ result: null, error: 'stop' }), stop: () => undefined };
      },
      log: () => undefined,
    });
    const proxyLine = `http://127.0.0.1:${proxy.port}`;
    fs.writeFileSync(
      settingsFile,
      JSON.stringify({
        network: {
          mode: 'direct',
          scope: 'split',
          proxy: proxyLine,
          agents: { claude: 'direct', codex: 'direct', antigravity: 'direct' },
        },
      }),
    );
    // Proxy is visible in providers list even when mode is direct and all agents are direct
    expect(configuredProxy(settingsFile)?.port).toBe(proxy.port);
    expect(svc.list().proxy).toContain(`127.0.0.1:${proxy.port}`);
    // Ordinary agents are direct
    expect(savedAgentNetwork(settingsFile, 'claude')).toEqual({ configured: true, proxy: null });
    expect(savedAgentNetwork(settingsFile, 'codex')).toEqual({ configured: true, proxy: null });
    expect(savedAgentNetwork(settingsFile, 'antigravity')).toEqual({ configured: true, proxy: null });

    // Provider with proxy: true ALWAYS uses the proxy strictly
    const { provider: proxied } = await svc.connect({ base_url: service.base, key: service.key, proxy: true });
    expect(proxy.tunnels.length).toBeGreaterThan(0);
    const tunnelsAfterProxied = proxy.tunnels.length;

    // Provider launch for Claude Code still gets HTTPS_PROXY even though ordinary Claude Code is direct
    const launch = launchForProfile(
      { provider: proxied.id, model: 'deepseek-v4-flash', name: 'OpenRouter' },
      'sess-1',
      { settingsFile, env: { QED_HOME: home }, keyCommand: (id) => `qed provider-key ${id}` },
    );
    expect(launch && !('problem' in launch) && launch.env.HTTPS_PROXY).toBe(proxyLine);

    // Provider with proxy: false goes directly when services mode is direct
    await svc.connect({ base_url: service.base, key: service.key, proxy: false });
    expect(proxy.tunnels.length).toBe(tunnelsAfterProxied);

    // Docs/AI agent run in split mode follows Claude's direct route (does not break Claude with provider's proxy)
    svc.startDocs(proxied.id);
    expect(docsRuns.at(-1)).toEqual({ proxy: null, configuredNetwork: true });

    // If the proxy fails, provider with proxy: true never falls back to direct
    fs.writeFileSync(
      settingsFile,
      JSON.stringify({
        network: {
          mode: 'prefer-proxy',
          scope: 'split',
          proxy: 'http://127.0.0.1:1',
          agents: { claude: 'direct', codex: 'direct', antigravity: 'direct' },
        },
      }),
    );
    const before = service.sent.length;
    await expect(netRequest({ url: service.base, proxy: savedProxy(settingsFile, true), timeoutMs: 2000 })).rejects.toThrow();
    expect(service.sent.length).toBe(before);
  });

  it('T-431: overTls rejects promptly when signal aborts during a stalled TLS handshake and destroys the underlying socket', async () => {
    const serverSockets = new Set<net.Socket>();
    const blackhole = net.createServer((s) => {
      serverSockets.add(s);
      s.resume();
      s.on('close', () => serverSockets.delete(s));
      s.on('error', () => undefined);
    });
    await new Promise<void>((r) => blackhole.listen(0, '127.0.0.1', r));
    const port = (blackhole.address() as net.AddressInfo).port;
    const raw = await new Promise<net.Socket>((resolve, reject) => {
      const s = net.connect({ host: '127.0.0.1', port }, () => resolve(s));
      s.once('error', reject);
    });
    try {
      const ac = new AbortController();
      const timeoutErr = Object.assign(new Error('handshake timed out'), { name: 'TimeoutError' });
      setTimeout(() => ac.abort(timeoutErr), 80);
      const t0 = Date.now();
      await expect(overTls(raw, '127.0.0.1', ac.signal)).rejects.toThrow('handshake timed out');
      expect(Date.now() - t0).toBeLessThan(3_000);
      expect(raw.destroyed).toBe(true);
    } finally {
      raw.destroy();
      for (const s of serverSockets) s.destroy();
      blackhole.close();
    }
  });

  it('T-431: overTls validates IP SAN when connecting by IP literal and rejects a localhost-only certificate', async () => {
    const ipCert = testTlsCert(['127.0.0.1']);
    const localhostCert = testTlsCert(['localhost']);
    let receivedSni: string | false | null | undefined;
    let onServerSecure!: () => void;
    const serverSecure = new Promise<void>((r) => {
      onServerSecure = r;
    });
    const ipServer = https.createServer({ cert: ipCert.cert, key: ipCert.key }, (_req, res) => res.end('ok'));
    ipServer.on('secureConnection', (s) => {
      receivedSni = s.servername;
      onServerSecure();
    });
    const hostServer = https.createServer({ cert: localhostCert.cert, key: localhostCert.key }, (_req, res) => res.end('ok'));
    await new Promise<void>((r) => ipServer.listen(0, '127.0.0.1', r));
    await new Promise<void>((r) => hostServer.listen(0, '127.0.0.1', r));
    const ipPort = (ipServer.address() as net.AddressInfo).port;
    const hostPort = (hostServer.address() as net.AddressInfo).port;
    const dial = (port: number) =>
      new Promise<net.Socket>((resolve, reject) => {
        const s = net.connect({ host: '127.0.0.1', port }, () => resolve(s));
        s.once('error', reject);
      });
    try {
      // 1) Matching IP SAN succeeds without sending SNI for an IP literal
      const sOk = await dial(ipPort);
      const tOk = await overTls(sOk, '127.0.0.1', undefined, { ca: ipCert.cert });
      await serverSecure;
      expect(tOk.authorized).toBe(true);
      expect(tOk.servername).toBeFalsy();
      expect(receivedSni).toBeFalsy();
      tOk.destroy();

      // 2) Certificate valid only for DNS:localhost is rejected when dialing 127.0.0.1
      const sBad = await dial(hostPort);
      await expect(overTls(sBad, '127.0.0.1', undefined, { ca: localhostCert.cert })).rejects.toThrow(/подпись 127\.0\.0\.1 не сошлась/);
      expect(sBad.destroyed).toBe(true);

      // 3) Embedded IPv4 in IPv6 SAN (::ffff:192.0.2.1) encodes to the right 16-byte IPv6 address
      const mappedCert = new crypto.X509Certificate(testTlsCert(['::ffff:192.0.2.1']).cert);
      expect(mappedCert.subjectAltName).toMatch(/IP Address:(?:0:0:0:0:0:FFFF:C000:201|::ffff:192\.0\.2\.1)/i);
    } finally {
      ipServer.closeAllConnections();
      ipServer.close();
      hostServer.closeAllConnections();
      hostServer.close();
    }
  });

  it('T-431: overTls/overTlsGuarded capture immediate ECONNRESET right after secureConnect without uncaughtException', async () => {
    const ipCert = testTlsCert(['127.0.0.1']);
    const server = https.createServer({ cert: ipCert.cert, key: ipCert.key }, (_req, res) => res.end('ok'));
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const port = (server.address() as net.AddressInfo).port;
    const dial = () =>
      new Promise<net.Socket>((resolve, reject) => {
        const s = net.connect({ host: '127.0.0.1', port }, () => resolve(s));
        s.once('error', reject);
      });

    const uncaught: Error[] = [];
    const onUncaught = (err: Error) => uncaught.push(err);
    process.on('uncaughtException', onUncaught);

    const origEmit = tls.TLSSocket.prototype.emit;
    let armed = true;
    tls.TLSSocket.prototype.emit = function (this: tls.TLSSocket, event: string | symbol, ...args: unknown[]) {
      const res = origEmit.call(this, event, ...args);
      if (armed && event === 'secureConnect') {
        // Trigger ECONNRESET synchronously right after `onOk()` before `.then()` runs
        this.destroy(Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }));
      }
      return res;
    };

    try {
      const s1 = await dial();
      await expect(overTls(s1, '127.0.0.1', undefined, { ca: ipCert.cert })).rejects.toMatchObject({ code: 'ECONNRESET' });

      const s2 = await dial();
      const { sock: t2, guard } = await overTlsGuarded(s2, '127.0.0.1', undefined, { ca: ipCert.cert });
      expect((guard.error as NodeJS.ErrnoException | null)?.code).toBe('ECONNRESET');
      expect(guard.closed || t2.destroyed).toBe(true);
      t2.on('error', () => undefined);
      guard.release();
      t2.destroy();

      await new Promise((r) => setTimeout(r, 40));
      expect(uncaught).toEqual([]);
    } finally {
      armed = false;
      tls.TLSSocket.prototype.emit = origEmit;
      process.off('uncaughtException', onUncaught);
      server.closeAllConnections();
      server.close();
    }
  });
});
