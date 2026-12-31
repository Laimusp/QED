import { sampleLoginUrl } from '../../../test/helpers/urls.js';
import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { agyRunEnv, cloudCodeUrl, geoDownText, localProxy } from './env.js';
import { agyBridgeFamily } from '../providers/agy.js';
import { agyFailure } from './failure.js';

describe('Antigravity without machine-specific defaults', () => {
  it('uses only the supplied environment for Cloud Code and never echoes URL credentials', () => {
    expect(cloudCodeUrl({}, 'win32')).toBeNull();
    const url = sampleLoginUrl('http://localhost:8022', 'user', 'secret');
    expect(cloudCodeUrl({ CLOUD_CODE_URL: ' ' + url }, 'linux')).toBe(url);
    expect(localProxy(url)).toEqual({ host: 'localhost', port: 8022 });
    expect(localProxy('http://127.0.0.2:9999')).toEqual({ host: '127.0.0.2', port: 9999 });
    expect(localProxy('http://localhost.:9999')).toEqual({ host: 'localhost.', port: 9999 });
    expect(localProxy('http://[::1]:9999')).toEqual({ host: '::1', port: 9999 });
    expect(localProxy('http://[::ffff:127.0.0.1]:9999')).toEqual({ host: '::ffff:7f00:1', port: 9999 });
    expect(localProxy('https://[::ffff:192.0.2.1]:443')).toBeNull();
    expect(localProxy('https://cloudcode-pa.googleapis.com')).toBeNull();
    expect(geoDownText(url)).not.toContain('secret');
    expect(agyFailure('UNSUPPORTED_LOCATION').text).not.toMatch(/гео-прокси/);
  });

  it('reads a new family and proxy at launch, validates the family, and keeps local bridges local', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-env-'));
    const file = path.join(home, 'settings.json');
    try {
      const fallback = agyBridgeFamily(file);
      expect(fallback).toBe('gemini-4-neon');
      const base = { QED_HOME: home, HTTP_PROXY: 'http://old.proxy:1234', https_proxy: 'http://old.proxy:1234', ALL_PROXY: 'socks://old.proxy:4321' };
      expect(agyRunEnv(base).HTTP_PROXY).toBe(base.HTTP_PROXY);
      fs.writeFileSync(file, JSON.stringify({ network: { mode: 'direct', proxy: 'https://proxy.example.org:8080' } }));
      const direct = agyRunEnv(base);
      for (const key of ['HTTP_PROXY', 'https_proxy', 'ALL_PROXY']) expect(direct[key]).toBeUndefined();
      fs.writeFileSync(file, JSON.stringify({ agy_bridge_family: 'custom-gemini', network: { mode: 'strict-proxy', proxy: 'https://example.org:8080' } }));
      expect(agyBridgeFamily(file)).toBe('custom-gemini');
      const env = agyRunEnv({ QED_HOME: home, NO_PROXY: '*', CLOUD_CODE_URL: 'https://cloud.example.org' });
      expect(env).toMatchObject({ HTTPS_PROXY: 'https://example.org:8080', NO_PROXY: '127.0.0.1,localhost,::1', CLOUD_CODE_URL: 'https://cloud.example.org' });
      fs.writeFileSync(file, JSON.stringify({ agy_bridge_family: 'invalid id', network: { mode: 'strict-proxy' } }));
      expect(agyBridgeFamily(file)).toBe(fallback);
      expect(() => agyRunEnv({ QED_HOME: home })).toThrow(/прокси/);
      // Split mode: Antigravity configured direct scrubs proxy vars; configured proxy applies even SOCKS5
      fs.writeFileSync(
        file,
        JSON.stringify({
          network: {
            mode: 'strict-proxy',
            scope: 'split',
            proxy: 'socks5://proxy.example.org:1080',
            agents: { claude: 'proxy', codex: 'proxy', antigravity: 'direct' },
          },
        }),
      );
      const splitDirect = agyRunEnv({ ...base, CLOUD_CODE_URL: 'https://cloud.example.org' });
      expect(splitDirect.HTTPS_PROXY).toBeUndefined();
      expect(splitDirect.HTTP_PROXY).toBeUndefined();
      expect(splitDirect.CLOUD_CODE_URL).toBe('https://cloud.example.org');
      fs.writeFileSync(
        file,
        JSON.stringify({
          network: {
            mode: 'direct',
            scope: 'split',
            proxy: 'socks5://proxy.example.org:1080',
            agents: { claude: 'direct', codex: 'direct', antigravity: 'proxy' },
          },
        }),
      );
      expect(agyRunEnv({ QED_HOME: home })).toMatchObject({ HTTPS_PROXY: 'socks5://proxy.example.org:1080', NO_PROXY: '127.0.0.1,localhost,::1' });
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
});
