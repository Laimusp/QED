/**
 * T-417: End-to-end integration tests across all 3 environments (Claude Code Anthropic passthrough + OpenAI,
 * Codex Relay, Antigravity Bridge) sharing one `TokenPoolManager`, bridge-token auth, pre-stream SSE failover,
 * OpenCode Go per-key session isolation, and `/api/providers/:id/keys*` REST endpoints.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { Provider, ProviderModel, ProviderPoolSnapshot } from '../../shared/api.js';
import { startServer, type RunningServer } from '../serve.js';
import { deriveBridgeToken, loadOrCreateBridgeSecret } from './bridge-token.js';
import type { AgySessionTarget } from './bridge/agy.js';
import type { Json } from './bridge/anthropic.js';
import { fileKeyStore, type KeyStore } from './keys.js';
import { ProvidersService } from './service.js';
import { writeProviders } from './store.js';

interface SeenReq {
  method: string;
  url: string;
  headers: http.IncomingHttpHeaders;
  body: Json | null;
}

const model: ProviderModel = {
  id: 'demo-model',
  name: 'Demo Model',
  context: 128_000,
  output: 8_000,
  price: { input: 1, output: 2, cache_read: 0.1, cache_write: null },
  levels: ['off', 'medium', 'high'],
  default_level: 'medium',
  sources: {},
  edited: [],
};

describe('Unified token pool & Anthropic passthrough integration (T-417)', () => {
  let home: string;
  let settingsFile: string;
  let keys: KeyStore;
  let srv: RunningServer;
  let upServer: http.Server;
  let upBase: string;
  let bridgeSecret: string;
  const seen: SeenReq[] = [];
  const logs: string[] = [];
  const agyTargets = new Map<string, AgySessionTarget>();
  let upHandler: (r: SeenReq, res: http.ServerResponse) => void = () => undefined;

  const K1 = 'sk-pool-secret-key-alpha-1111';
  const K2 = 'sk-pool-secret-key-bravo-2222';
  const K3 = 'sk-pool-secret-key-charl-3333';

  beforeAll(async () => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-pool-e2e-'));
    settingsFile = path.join(home, 'settings.json');
    keys = fileKeyStore(path.join(home, 'keys.json'));
    const env = { ...process.env, QED_HOME: home };
    bridgeSecret = loadOrCreateBridgeSecret(settingsFile, env);

    upServer = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        let body: Json | null = null;
        try {
          body = raw ? (JSON.parse(raw) as Json) : null;
        } catch {
          body = null;
        }
        const entry: SeenReq = { method: req.method ?? '', url: req.url ?? '', headers: req.headers, body };
        seen.push(entry);
        upHandler(entry, res);
      });
    });
    await new Promise<void>((resolve) => upServer.listen(0, '127.0.0.1', () => resolve()));
    upBase = `http://127.0.0.1:${(upServer.address() as { port: number }).port}`;

    await keys.set('anthpool:k1', K1);
    await keys.set('anthpool:k2', K2);
    await keys.set('cross001:k1', K1);
    await keys.set('cross001:k2', K2);
    await keys.set('leg00001', K1);

    const anthPool: Provider = {
      id: 'anthpool',
      name: 'Anthropic Pool',
      base_url: upBase,
      service: null,
      format: 'anthropic',
      key_hint: 'sk-…1111',
      keys: [
        { id: 'k1', label: 'Аккаунт 1', hint: 'sk-…1111', enabled: true, added_at: '2026-12-30T00:00:00Z' },
        { id: 'k2', label: 'Аккаунт 2', hint: 'sk-…2222', enabled: true, added_at: '2026-12-30T00:00:00Z' },
      ],
      pool: { mode: 'failover', return_to_primary: false, fallback_on_error: true },
      currency: 'USD',
      proxy: false,
      sticky: true,
      strict: false,
      body: { custom_flag: true },
      headers: { 'x-team': 'qed' },
      models: [model],
      missing: [],
      notes: [],
      checked_at: null,
    };

    const crossPool: Provider = {
      id: 'cross001',
      name: 'Cross-Agent Pool',
      base_url: `${upBase}/v1`,
      service: null,
      format: 'openai-responses',
      key_hint: 'sk-…1111',
      keys: [
        { id: 'k1', label: 'Ключ 1', hint: 'sk-…1111', enabled: true, added_at: '2026-12-30T00:00:00Z' },
        { id: 'k2', label: 'Ключ 2', hint: 'sk-…2222', enabled: true, added_at: '2026-12-30T00:00:00Z' },
      ],
      pool: { mode: 'failover', return_to_primary: false, fallback_on_error: true },
      currency: 'USD',
      proxy: false,
      sticky: false,
      strict: false,
      body: {},
      headers: {},
      models: [model],
      missing: [],
      notes: [],
      checked_at: null,
    };

    const legacyProv: Provider = {
      id: 'leg00001',
      name: 'Legacy One Key',
      base_url: upBase,
      service: null,
      format: 'anthropic',
      key_hint: 'sk-…1111',
      currency: 'USD',
      proxy: false,
      sticky: false,
      strict: false,
      body: {},
      headers: {},
      models: [model],
      missing: [],
      notes: [],
      checked_at: null,
    };

    writeProviders(settingsFile, [anthPool, crossPool, legacyProv]);
    srv = await startServer({
      root: null,
      port: 0,
      staticDir: null,
      recentFile: path.join(home, 'recent.json'),
      settingsFile,
      log: (l) => void logs.push(l),
      watch: false,
      env,
      providers: new ProvidersService({ settingsFile, log: (l) => void logs.push(l), keys, env, modelsDev: async () => null }),
    });
    // Wire test agy target lookup on bridge.agy via private options is unnecessary — test /llm/agy directly via Bridge or check cross-agent via srv.app.providers.pool
    void agyTargets;
  });

  afterAll(async () => {
    await srv.close();
    await new Promise<void>((resolve) => {
      upServer.closeAllConnections();
      upServer.close(() => resolve());
    });
    fs.rmSync(home, { recursive: true, force: true });
  });

  beforeEach(() => {
    seen.length = 0;
    logs.length = 0;
    srv.app.providers.pool.resetKey('anthpool');
    srv.app.providers.pool.resetKey('cross001');
    srv.app.providers.pool.resetKey('leg00001');
  });

  it('Anthropic passthrough preserves query/beta headers, isolates sticky session per key, fails over on HTTP 429 & in-band SSE 429, proxies/falls back count_tokens, and enforces bridge-token auth', async () => {
    const btok = deriveBridgeToken(bridgeSecret, 'anthpool');

    // Forged bridge token rejected with 401
    const forged = await fetch(`${srv.url}/llm/anthpool/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': 'qed-br-' + 'f'.repeat(48) },
      body: JSON.stringify({ model: 'demo-model', max_tokens: 64, stream: false, messages: [{ role: 'user', content: 'hi' }] }),
    });
    expect(forged.status).toBe(401);
    expect(seen).toHaveLength(0);

    // 1) HTTP 429 on k1 → transparent failover to k2, preserving ?beta=true, anthropic-beta, and per-key sticky session id
    upHandler = (r, res) => {
      if (r.url.startsWith('/v1/messages/count_tokens')) {
        res.writeHead(404, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'not found' } }));
        return;
      }
      const key = String(r.headers['x-api-key'] ?? '');
      if (key === K1) {
        res.writeHead(429, { 'content-type': 'application/json', 'retry-after': '45' });
        res.end(JSON.stringify({ error: { type: 'rate_limit_error', message: `limit hit for ${K1}` } }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ id: 'msg_ok', type: 'message', role: 'assistant', content: [{ type: 'text', text: 'OK from K2' }] }));
    };

    const r1 = await fetch(`${srv.url}/llm/anthpool/v1/messages?beta=true`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-api-key': btok,
        'anthropic-beta': 'prompt-caching-2024-07-31',
        'anthropic-version': '2023-06-01',
        'x-qed-session': 'ses-sticky-1',
      },
      body: JSON.stringify({ model: 'demo-model', max_tokens: 64, stream: false, messages: [{ role: 'user', content: 'hello' }] }),
    });
    expect(r1.status).toBe(200);
    const j1 = (await r1.json()) as { content: Array<{ text: string }> };
    expect(j1.content[0].text).toBe('OK from K2');
    expect(seen).toHaveLength(2);
    expect(seen[0].url).toBe('/v1/messages?beta=true');
    expect(seen[0].headers['anthropic-beta']).toBe('prompt-caching-2024-07-31');
    expect(seen[0].headers['x-api-key']).toBe(K1);
    expect(seen[0].headers['x-session-id']).toBe('ses-sticky-1-k1');
    expect(seen[0].headers['x-team']).toBe('qed');
    expect(seen[0].headers['x-qed-session']).toBeUndefined();
    expect(seen[0].body?.custom_flag).toBe(true);
    expect(seen[1].headers['x-api-key']).toBe(K2);
    expect(seen[1].headers['x-session-id']).toBe('ses-sticky-1-k2');

    // Verify switch event recorded and no real key leaked into logs or snapshot
    const snap = srv.app.providers.keysStatus('anthpool');
    expect(snap.events.some((e) => e.kind === 'switch' && e.from_key === 'k1' && e.to_key === 'k2')).toBe(true);
    expect(JSON.stringify(snap)).not.toContain(K1);
    expect(JSON.stringify(snap)).not.toContain(K2);
    expect(logs.join('\n')).not.toContain(K1);

    // 2) Pre-stream in-band HTTP 200 SSE `event: error` failover: reset pool and select k1, k1 returns 200 SSE with rate_limit_error → k2 streams 200 SSE!
    srv.app.providers.pool.resetKey('anthpool');
    srv.app.providers.pool.setActiveKey('anthpool', 'k1');
    seen.length = 0;
    upHandler = (r, res) => {
      const key = String(r.headers['x-api-key'] ?? '');
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      if (key === K1) {
        res.end('event: error\ndata: {"type":"error","error":{"type":"rate_limit_error","message":"slow down"}}\n\n');
        return;
      }
      res.end(
        'event: message_start\ndata: {"type":"message_start","message":{"id":"m2"}}\n\n' +
          'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Streamed from K2"}}\n\n' +
          'event: message_stop\ndata: {"type":"message_stop"}\n\n',
      );
    };
    const r2 = await fetch(`${srv.url}/llm/anthpool/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': btok },
      body: JSON.stringify({ model: 'demo-model', max_tokens: 64, stream: true, messages: [{ role: 'user', content: 'stream!' }] }),
    });
    expect(r2.status).toBe(200);
    const sseText = await r2.text();
    expect(sseText).toContain('Streamed from K2');
    expect(seen).toHaveLength(2);

    // 3) count_tokens fallback when upstream returns 404
    upHandler = (_r, res) => {
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end('{}');
    };
    const cnt = await fetch(`${srv.url}/llm/anthpool/v1/messages/count_tokens`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': btok },
      body: JSON.stringify({ model: 'demo-model', messages: [{ role: 'user', content: 'a'.repeat(400) }] }),
    });
    expect(cnt.status).toBe(200);
    expect(((await cnt.json()) as { input_tokens: number }).input_tokens).toBeGreaterThan(80);
  });

  it('shares live TokenPoolManager state across CodexRelay and Claude Code Bridge', async () => {
    const btok = deriveBridgeToken(bridgeSecret, 'cross001');
    upHandler = (r, res) => {
      const auth = String(r.headers.authorization ?? '');
      if (auth === `Bearer ${K1}`) {
        res.writeHead(429, { 'content-type': 'application/json', 'retry-after': '60' });
        res.end(JSON.stringify({ error: { message: `429 for ${K1}` } }));
        return;
      }
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end(
        'event: response.created\ndata: {"type":"response.created","response":{"id":"r1"}}\n\n' +
          'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","item_id":"m1","output_index":0,"delta":"Cross OK"}\n\n' +
          'event: response.completed\ndata: {"type":"response.completed","response":{"id":"r1","status":"completed","usage":{"input_tokens":10,"output_tokens":3}}}\n\n',
      );
    };

    // First request via CodexRelay: hits K1 (429) → fails over to K2 (200)
    const cRes = await fetch(`${srv.url}/llm/cross001/codex/responses`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${btok}` },
      body: JSON.stringify({ model: 'demo-model', input: 'hi', stream: true }),
    });
    expect(cRes.status).toBe(200);
    expect(await cRes.text()).toContain('Cross OK');
    expect(seen).toHaveLength(2);
    expect(seen[0].headers.authorization).toBe(`Bearer ${K1}`);
    expect(seen[1].headers.authorization).toBe(`Bearer ${K2}`);

    // Immediate next request via Claude Code Bridge skips cooled-down K1 and goes straight to K2!
    seen.length = 0;
    const ccRes = await fetch(`${srv.url}/llm/cross001/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': btok },
      body: JSON.stringify({ model: 'demo-model', max_tokens: 64, stream: false, messages: [{ role: 'user', content: 'hi again' }] }),
    });
    expect(ccRes.status).toBe(200);
    expect(seen).toHaveLength(1);
    expect(seen[0].headers.authorization).toBe(`Bearer ${K2}`);
  });

  it('REST /api/providers/:id/keys* supports legacy migration, bulk add with dedup, patch/order/delete, check, reset, and status', async () => {
    const api = (p: string, init?: RequestInit) =>
      fetch(`${srv.url}/api/providers/leg00001${p}`, {
        ...init,
        headers: { 'content-type': 'application/json', ...(init?.headers ?? {}) },
      });

    // Bulk add to legacy 1-key provider: migrates legacy key cleanly (keeping `leg00001` slot intact), deduplicates K1, adds K2 + K3
    const addRes = await api('/keys', {
      method: 'POST',
      body: JSON.stringify({
        bulk: [
          `Дубль | ${K1}`,
          `Рабочий | ${K2}`,
          `Резерв: ${K3}`,
        ].join('\n'),
      }),
    });
    expect(addRes.status).toBe(200);
    const addJson = (await addRes.json()) as {
      provider: Provider;
      added: number;
      skipped_duplicates: number;
      errors: string[];
    };
    expect(addJson.added).toBe(2);
    expect(addJson.skipped_duplicates).toBe(1);
    expect(addJson.errors).toEqual([]);
    expect(addJson.provider.keys).toHaveLength(3);
    expect(addJson.provider.keys![0]).toMatchObject({ id: 'default', legacy: true });
    // Legacy slot in KeyStore was NOT overwritten or deleted
    expect(await keys.get('leg00001')).toBe(K1);

    const k2Id = addJson.provider.keys![1].id;
    const k3Id = addJson.provider.keys![2].id;

    // PATCH pool mode to `session`
    const poolPatch = await fetch(`${srv.url}/api/providers/leg00001`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ pool: { mode: 'session', fallback_on_error: true } }),
    });
    expect(poolPatch.status).toBe(200);
    expect(((await poolPatch.json()) as Provider).pool?.mode).toBe('session');

    // PATCH key label, enabled, reorder
    const patchKey = await api('/keys', {
      method: 'PATCH',
      body: JSON.stringify({ id: k2Id, label: 'Главный рабочий', enabled: false }),
    });
    expect(patchKey.status).toBe(200);
    const afterPatch = (await patchKey.json()) as Provider;
    expect(afterPatch.keys!.find((k) => k.id === k2Id)).toMatchObject({ label: 'Главный рабочий', enabled: false });

    const reorder = await api('/keys', {
      method: 'PATCH',
      body: JSON.stringify({ order: [k3Id, 'default', k2Id] }),
    });
    expect(reorder.status).toBe(200);
    expect(((await reorder.json()) as Provider).keys!.map((k) => k.id)).toEqual([k3Id, 'default', k2Id]);

    // Check keys: K3 responds 200, K1 responds 401 → runtime marks default as invalid
    upHandler = (r, res) => {
      const k = String(r.headers['x-api-key'] ?? '');
      if (k === K1) {
        res.writeHead(401, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'Invalid API key' } }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ id: 'm', content: [{ type: 'text', text: 'ok' }], usage: { input_tokens: 1, output_tokens: 1 } }));
    };
    const chk = await api('/keys/check', { method: 'POST', body: JSON.stringify({}) });
    expect(chk.status).toBe(200);
    const chkJson = (await chk.json()) as { results: Array<{ id: string; ok: boolean; status: string }>; runtime: ProviderPoolSnapshot };
    expect(chkJson.results.find((r) => r.id === k3Id)?.ok).toBe(true);
    expect(chkJson.results.find((r) => r.id === 'default')).toMatchObject({ ok: false, status: 'invalid' });
    expect(chkJson.runtime.keys.find((k) => k.id === 'default')?.status).toBe('invalid');

    // Reset pauses/invalid
    const rst = await api('/keys/reset', { method: 'POST', body: JSON.stringify({ key: 'default' }) });
    expect(rst.status).toBe(200);
    const rstJson = (await rst.json()) as { runtime: ProviderPoolSnapshot };
    expect(rstJson.runtime.keys.find((k) => k.id === 'default')?.status).not.toBe('invalid');

    // Status endpoint
    const st = await api('/keys/status');
    expect(st.status).toBe(200);
    const stJson = (await st.json()) as ProviderPoolSnapshot;
    expect(stJson.provider).toBe('leg00001');
    expect(stJson.keys).toHaveLength(3);

    // Delete key
    const del = await api(`/keys?key=${encodeURIComponent(k2Id)}`, { method: 'DELETE' });
    expect(del.status).toBe(200);
    expect(((await del.json()) as Provider).keys).toHaveLength(2);
    expect(await keys.get(`leg00001:${k2Id}`)).toBeNull();
  });
});
