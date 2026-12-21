import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fakeProxy, type FakeProxy } from '../voice/_fakes.test.js';
import { fakeService, type FakeService } from './_fakes.test.js';
import { ProvidersService } from './service.js';
import { fileKeyStore } from './keys.js';
import { netRequest, savedProxy } from './net.js';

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
});
