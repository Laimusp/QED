import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fakeProxy, type FakeProxy } from '../voice/fakes-testkit.js';
import { fakeService, type FakeService } from './fakes-testkit.js';
import { ProvidersService } from './service.js';
import { fileKeyStore } from './keys.js';
import { configuredProxy, netRequest, savedAgentNetwork, savedProxy } from './net.js';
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
});
