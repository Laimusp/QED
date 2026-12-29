/**
 * T-371: OpenCode Go built-in provider end-to-end tests:
 * - Strict fake OpenCode Go server requiring `x-opencode-session` on every inference request (HTTP 400 MissingSessionID otherwise)
 * - Connect via `/inference/go` with `oc_sk_...` → 1-request `/v1/usage` check (5h/week/month limits, 403 EntitlementError,
 *   no fallback to paid model generation on 429/5xx/bad-JSON/network errors — M2)
 * - OpenCode V2 catalog load + model check (levels + cache) with `x-opencode-session`
 * - Native `openai-chat` and `openai-responses` fallbacks preserved across re-check and `applyAi` (M4),
 *   strict `checkOpenAi` validation (M7: forces stream=false, rejects HTML/error 200, missing usage, prompt_cache_hit_tokens, cache retry)
 * - `GET /api/providers/:id/usage` live limits read, caching, coalescing, stale-rev race guard (M6), 401/403/429/5xx/bad-JSON + key scrubbing (m6)
 * - `learn()` on built-in Go preserves `paths`, `catalog_url`, `key_url`, `usage_url`, `models_dev`, mandatory `sticky` and does not hijack Console (M1)
 * - Legacy `service: null` upgrade on `checkConnection` (m1), atomic `patch()` validation before key write (m7), UI `hasRequiredSticky` (m2)
 * - Stable, isolated `x-opencode-session` + case-insensitive header merge / `x-qed-session` stripping (M5, m3) across Claude Code, Codex, and Antigravity
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { hasRequiredSticky, hasUsage } from '../../shared/api.js';
import { startServer, type RunningServer } from '../serve.js';
import { CodexModelsService } from '../codex/models.js';
import type { DocsResult, DocsRunning } from './docs.js';
import { fileKeyStore, type KeyStore } from './keys.js';
import { keyLine, parseOpenCodeGoUsage } from './probe.js';
import { ProviderRefusal, ProvidersService } from './service.js';
import { learnedServices, serviceOfUrl } from './services.js';
import { readProviders, writeProviders } from './store.js';
import type { AgySessionTarget } from './bridge/agy.js';
import type { Json } from './bridge/anthropic.js';

const fixture = (name: string) => JSON.parse(fs.readFileSync(path.join(import.meta.dirname, 'fixtures', name), 'utf8')) as unknown;

interface SeenReq {
  method: string;
  path: string;
  headers: http.IncomingHttpHeaders;
  body: Json | null;
}

type ChatBehavior = 'normal' | 'html200' | 'error200' | 'sse200' | 'noUsage' | 'hitTokensOnly' | 'missThenHit';

interface FakeOpenCodeGo {
  base: string;
  key: string;
  key2: string;
  noSubKey: string;
  forbiddenKey: string;
  seen: SeenReq[];
  usageStatus: number;
  usagePayload: unknown;
  usagePayloadByKey: Record<string, unknown>;
  usageRawText: string | null;
  usageGate: (() => Promise<void>) | null;
  chatBehavior: ChatBehavior;
  reset(): void;
  close(): Promise<void>;
}

const DEFAULT_USAGE = {
  usage: {
    rolling: { status: 'ok', percent: 30, resetsAt: '2026-12-24T04:00:00.000Z' },
    weekly: { status: 'ok', percent: 15, resetsAt: '2026-12-28T00:00:00.000Z' },
    monthly: { status: 'ok', percent: 42, resetsAt: '2027-01-01T00:00:00.000Z' },
  },
};

async function fakeOpenCodeGo(): Promise<FakeOpenCodeGo> {
  const seenPrompts = new Map<string, number>();
  const catalog = fixture('opencode-go-models.json');
  const fake: FakeOpenCodeGo = {
    base: '',
    key: 'oc_sk_test_valid_key_000001',
    key2: 'oc_sk_test_second_key_000004',
    noSubKey: 'oc_sk_test_nosub_key_000002',
    forbiddenKey: 'oc_sk_test_forbid_key_000003',
    seen: [],
    usageStatus: 200,
    usagePayload: DEFAULT_USAGE,
    usagePayloadByKey: {},
    usageRawText: null,
    usageGate: null,
    chatBehavior: 'normal',
    reset() {
      fake.seen.length = 0;
      seenPrompts.clear();
      fake.usageStatus = 200;
      fake.usagePayload = DEFAULT_USAGE;
      fake.usagePayloadByKey = {};
      fake.usageRawText = null;
      fake.usageGate = null;
      fake.chatBehavior = 'normal';
    },
    close: async () => undefined,
  };
  const srv = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      void (async () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        let body: Json | null = null;
        try {
          body = raw ? (JSON.parse(raw) as Json) : null;
        } catch {
          body = null;
        }
        const p = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
        fake.seen.push({ method: req.method ?? '', path: p, headers: req.headers, body });
        const send = (status: number, json: unknown) => {
          res.writeHead(status, { 'content-type': 'application/json' });
          res.end(JSON.stringify(json));
        };
        const bearer = typeof req.headers.authorization === 'string' ? req.headers.authorization.replace(/^Bearer\s+/i, '') : '';
        const xKey = typeof req.headers['x-api-key'] === 'string' ? req.headers['x-api-key'] : '';
        const tok = bearer || xKey;
        const validTok = tok === fake.key || tok === fake.key2;

        if (p === '/inference/go/v1/usage' && req.method === 'GET') {
          if (fake.usageGate) {
            const gate = fake.usageGate;
            fake.usageGate = null;
            await gate();
          }
          if (tok === fake.noSubKey) return send(403, { type: 'error', error: { type: 'EntitlementError', message: `OpenCode Go subscription required for ${tok}` } });
          if (tok === fake.forbiddenKey) return send(403, { type: 'error', error: { type: 'ForbiddenError', message: `Access denied for ${tok}` } });
          if (!validTok) return send(401, { type: 'error', error: { type: 'AuthError', message: `Unauthorized ${tok}` } });
          if (fake.usageRawText !== null) {
            res.writeHead(fake.usageStatus, { 'content-type': 'text/html' });
            res.end(fake.usageRawText);
            return;
          }
          return send(fake.usageStatus, fake.usagePayloadByKey[tok] ?? fake.usagePayload);
        }

        if ((p === '/inference/go/v1/models' || p === '/inference/v1/models') && req.method === 'GET') {
          if (tok && !validTok) return send(401, { type: 'error', error: { type: 'AuthError', message: 'Unauthorized' } });
          return send(200, catalog);
        }

        // Mirror real OpenCode Go: enforce x-opencode-session BEFORE auth on every inference endpoint
        const session = typeof req.headers['x-opencode-session'] === 'string' ? req.headers['x-opencode-session'].trim() : '';
        if (!session) {
          return send(400, {
            type: 'error',
            error: {
              type: 'MissingSessionID',
              message: 'Request is missing x-opencode-session and cannot be routed efficiently.',
            },
          });
        }
        if (!validTok) return send(401, { type: 'error', error: { type: 'authentication_error', message: 'Invalid credential' } });

        if (p === '/inference/go/anthropic/v1/messages' && req.method === 'POST') {
          const model = String(body?.model ?? '');
          const sys = JSON.stringify(body?.system ?? '');
          const long = sys.length > 10_000;
          const k = `anth:${session}:${sys}`;
          const count = seenPrompts.get(k) ?? 0;
          if (long) seenPrompts.set(k, count + 1);
          const hit = long && count >= 1;
          if (body?.stream === true) {
            res.writeHead(200, { 'content-type': 'text/event-stream' });
            res.end(
              [
                `event: message_start\ndata: ${JSON.stringify({ type: 'message_start', message: { id: 'm1', usage: { input_tokens: 20, cache_read_input_tokens: 10 } } })}\n\n`,
                'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n',
                'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Go Anthropic OK"}}\n\n',
                'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n',
                'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":4}}\n\n',
                'event: message_stop\ndata: {"type":"message_stop"}\n\n',
              ].join(''),
            );
            return;
          }
          return send(200, {
            id: `msg_${fake.seen.length}`,
            type: 'message',
            role: 'assistant',
            model,
            content: [{ type: 'text', text: 'OK' }],
            stop_reason: 'end_turn',
            usage: { input_tokens: hit ? 10 : long ? 4500 : 12, output_tokens: 2, cache_read_input_tokens: hit ? 4490 : 0, cache_creation_input_tokens: 0 },
          });
        }

        if (p === '/inference/go/openai/v1/chat/completions' && req.method === 'POST') {
          if (fake.chatBehavior === 'html200') {
            res.writeHead(200, { 'content-type': 'text/html' });
            res.end('<html><body>Proxy login page</body></html>');
            return;
          }
          if (fake.chatBehavior === 'error200') {
            return send(200, { error: { message: 'upstream overloaded' } });
          }
          if (fake.chatBehavior === 'sse200') {
            res.writeHead(200, { 'content-type': 'text/event-stream' });
            res.end('data: {"choices":[{"delta":{"content":"OK"}}]}\n\ndata: [DONE]\n\n');
            return;
          }
          const msgs = JSON.stringify(body?.messages ?? []);
          const long = msgs.length > 10_000;
          const k = `chat:${session}:${msgs}`;
          const count = seenPrompts.get(k) ?? 0;
          if (long) seenPrompts.set(k, count + 1);
          const hit = long && (fake.chatBehavior === 'missThenHit' ? count >= 2 : count >= 1);
          if (body?.stream === true) {
            res.writeHead(200, { 'content-type': 'text/event-stream' });
            res.write('data: {"id":"c1","choices":[{"index":0,"delta":{"role":"assistant","reasoning_content":"Think Go"},"finish_reason":null}]}\n\n');
            res.write('data: {"id":"c1","choices":[{"index":0,"delta":{"content":"Go Chat OK"},"finish_reason":null}]}\n\n');
            res.write('data: {"id":"c1","choices":[{"index":0,"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":100,"completion_tokens":5,"prompt_tokens_details":{"cached_tokens":90}}}\n\n');
            res.end('data: [DONE]\n\n');
            return;
          }
          if (fake.chatBehavior === 'noUsage') {
            return send(200, { id: 'c1', object: 'chat.completion', choices: [{ index: 0, message: { role: 'assistant', content: 'OK' } }] });
          }
          if (fake.chatBehavior === 'hitTokensOnly') {
            return send(200, {
              id: 'c1',
              object: 'chat.completion',
              choices: [{ index: 0, message: { role: 'assistant', content: 'OK' } }],
              usage: { prompt_tokens: long ? 4500 : 12, completion_tokens: 2, prompt_cache_hit_tokens: hit ? 4480 : 0 },
            });
          }
          return send(200, {
            id: 'c1',
            object: 'chat.completion',
            choices: [{ index: 0, message: { role: 'assistant', content: 'OK' } }],
            usage: { prompt_tokens: long ? 4500 : 12, completion_tokens: 2, prompt_tokens_details: { cached_tokens: hit ? 4490 : 0 } },
          });
        }

        if (p === '/inference/go/openai/v1/responses' && req.method === 'POST') {
          const instr = JSON.stringify(body?.instructions ?? '');
          const long = instr.length > 10_000;
          const k = `resp:${session}:${instr}`;
          const count = seenPrompts.get(k) ?? 0;
          if (long) seenPrompts.set(k, count + 1);
          const hit = long && count >= 1;
          if (body?.stream === true) {
            res.writeHead(200, { 'content-type': 'text/event-stream' });
            res.end(
              'event: response.created\ndata: {"type":"response.created","response":{"id":"r1"}}\n\n' +
                'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"Go Responses OK"}\n\n' +
                'event: response.completed\ndata: {"type":"response.completed","response":{"id":"r1","status":"completed","output":[],"usage":{"input_tokens":50,"output_tokens":4,"input_tokens_details":{"cached_tokens":40}}}}\n\n',
            );
            return;
          }
          return send(200, {
            id: 'r1',
            object: 'response',
            status: 'completed',
            output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'OK' }] }],
            usage: { input_tokens: long ? 4500 : 12, output_tokens: 2, input_tokens_details: { cached_tokens: hit ? 4490 : 0 } },
          });
        }

        send(404, { error: { message: `not found: ${p}` } });
      })();
    });
  });
  await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', () => resolve()));
  fake.base = `http://127.0.0.1:${(srv.address() as { port: number }).port}`;
  fake.close = () =>
    new Promise<void>((resolve) => {
      srv.closeAllConnections();
      srv.close(() => resolve());
    });
  return fake;
}

describe('OpenCode Go usage parser, flags, and keyLine (T-371)', () => {
  it('parses rolling 5h, weekly, monthly usage and formats keyLine', () => {
    const raw = {
      usage: {
        rolling: { status: 'ok', percent: 30, resetsAt: '2026-12-24T04:00:00.000Z' },
        weekly: { status: 'rate-limited', percent: 100, resetsAt: '2026-12-28T00:00:00.000Z' },
        monthly: { status: 'ok', percent: 50, resetsAt: '2027-01-01T00:00:00.000Z' },
      },
    };
    expect(parseOpenCodeGoUsage(raw)).toEqual([
      { kind: 'five_hour', status: 'ok', used: 30, resets_at: '2026-12-24T04:00:00.000Z' },
      { kind: 'weekly', status: 'rate-limited', used: 100, resets_at: '2026-12-28T00:00:00.000Z' },
      { kind: 'monthly', status: 'ok', used: 50, resets_at: '2027-01-01T00:00:00.000Z' },
    ]);
    expect(keyLine(raw)).toBe('ключ подошёл · лимиты Go: 5 ч 30%, неделя 100% (исчерпан), месяц 50%');
    expect(parseOpenCodeGoUsage({ data: { limit_remaining: 10 } })).toBeNull();
    expect(hasUsage({ service: 'opencode-go' })).toBe(true);
    expect(hasUsage({ service: 'openrouter' })).toBe(false);
    expect(hasRequiredSticky({ service: 'opencode-go' })).toBe(true);
    expect(hasRequiredSticky({ service: 'openrouter' })).toBe(false);
  });
});

describe('OpenCode Go end-to-end: connect, catalog, check, usage, learn, AI, and all 3 agents (T-371)', () => {
  let home: string;
  let settingsFile: string;
  let fake: FakeOpenCodeGo;
  let srv: RunningServer;
  let ks: KeyStore;
  let prevHome: string | undefined;
  let prevKeystore: string | undefined;
  let nextDocs: DocsResult | null = null;
  const agyTargets = new Map<string, AgySessionTarget>();

  const writeFakeServices = () => {
    const dir = path.join(home, 'services');
    fs.rmSync(dir, { recursive: true, force: true });
    fs.mkdirSync(dir, { recursive: true });
    // Mirror built-in `opencode-go` and `opencode` services pointing at our local strict fake
    fs.writeFileSync(
      path.join(dir, 'opencode-go.json'),
      JSON.stringify({
        id: 'opencode-go',
        name: 'OpenCode Go',
        hosts: ['127.0.0.1'],
        paths: ['/inference/go'],
        format: 'anthropic',
        base_url: `${fake.base}/inference/go/anthropic`,
        openai_url: `${fake.base}/inference/go/openai/v1`,
        responses_url: `${fake.base}/inference/go/openai/v1`,
        currency: 'USD',
        catalog: 'opencode',
        catalog_url: `${fake.base}/inference/go/v1/models`,
        key_url: `${fake.base}/inference/go/v1/usage`,
        usage_url: `${fake.base}/inference/go/v1/usage`,
        models_dev: 'opencode-go',
        levels: { kind: 'effort' },
        sticky: { headers: { 'x-opencode-session': '{session}' }, required: true },
        cache: 'auto',
        notes: ['для DeepSeek включи регион Global'],
      }),
    );
    fs.writeFileSync(
      path.join(dir, 'opencode.json'),
      JSON.stringify({
        id: 'opencode',
        name: 'OpenCode Console',
        hosts: ['127.0.0.1'],
        format: 'anthropic',
        base_url: `${fake.base}/inference/anthropic`,
        openai_url: `${fake.base}/inference/openai/v1`,
        responses_url: `${fake.base}/inference/openai/v1`,
        currency: 'USD',
        catalog: 'opencode',
        catalog_url: `${fake.base}/inference/v1/models`,
        key_url: `${fake.base}/inference/v1/models`,
        models_dev: 'opencode',
        levels: { kind: 'effort' },
        sticky: { headers: { 'x-opencode-session': '{session}' } },
        cache: 'auto',
        notes: [],
      }),
    );
  };

  beforeAll(async () => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-opencode-go-'));
    settingsFile = path.join(home, 'settings.json');
    prevHome = process.env.QED_HOME;
    prevKeystore = process.env.QED_KEYSTORE;
    process.env.QED_HOME = home;
    process.env.QED_KEYSTORE = 'file';
    fake = await fakeOpenCodeGo();
    writeFakeServices();
    ks = fileKeyStore(path.join(home, 'provider-keys.json'));
    const env = { QED_HOME: home };
    const providers = new ProvidersService({
      settingsFile,
      log: () => undefined,
      keys: ks,
      env,
      modelsDev: async () => null,
      cacheWaitMs: 1,
      keyCommand: (id) => `qed provider-key ${id}`,
      docs: (): DocsRunning => ({
        done: Promise.resolve({ result: nextDocs, error: nextDocs ? null : 'нет ответа' }),
        stop: () => undefined,
      }),
    });
    srv = await startServer({
      root: null,
      port: 0,
      staticDir: null,
      recentFile: path.join(home, 'recent.json'),
      settingsFile,
      log: () => undefined,
      watch: false,
      providers,
      codexModels: new CodexModelsService({ read: async () => ({ models: [] }) }),
    });
    srv.app.bridge.agy.setResolver((sid) => agyTargets.get(sid) ?? null);
  });

  afterAll(async () => {
    try {
      await srv?.close();
      await fake?.close();
    } finally {
      if (prevHome === undefined) delete process.env.QED_HOME;
      else process.env.QED_HOME = prevHome;
      if (prevKeystore === undefined) delete process.env.QED_KEYSTORE;
      else process.env.QED_KEYSTORE = prevKeystore;
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  beforeEach(() => {
    fake.reset();
    agyTargets.clear();
    nextDocs = null;
    writeProviders(settingsFile, []);
    writeFakeServices();
  });

  it('connects /inference/go with oc_sk_..., loads V2 catalog, checks levels+cache with x-opencode-session, refuses sticky=false atomically (m7), and never falls through to paid model calls on /usage errors (M2)', async () => {
    // 403 EntitlementError (valid key, no Go subscription) — key scrubbed from message (m6)
    const noSub = await srv.app.providers.connect({ base_url: `${fake.base}/inference/go`, key: fake.noSubKey }).catch((e: ProviderRefusal) => e);
    expect(noSub).toBeInstanceOf(ProviderRefusal);
    expect((noSub as ProviderRefusal).message).toMatch(/нет активной подписки.*OpenCode Go subscription required/);
    expect((noSub as ProviderRefusal).message).not.toContain(fake.noSubKey);

    // M2: /usage 429, 500, and invalid JSON 200 fail fast without ever calling /v1/messages or /chat/completions
    for (const bad of [
      { status: 429, raw: null, payload: { error: { message: 'slow down' } }, re: /слишком много запросов/ },
      { status: 500, raw: null, payload: { error: { message: 'boom' } }, re: /сервис ответил 500/ },
      { status: 200, raw: '<html>oops</html>', payload: null, re: /неожиданный ответ/ },
      { status: 200, raw: null, payload: { wrong: true }, re: /неожиданный ответ/ },
    ]) {
      fake.reset();
      fake.usageStatus = bad.status;
      fake.usageRawText = bad.raw;
      fake.usagePayload = bad.payload;
      const err = await srv.app.providers.connect({ base_url: `${fake.base}/inference/go`, key: fake.key }).catch((e: ProviderRefusal) => e);
      expect(err).toBeInstanceOf(ProviderRefusal);
      expect((err as ProviderRefusal).message).toMatch(bad.re);
      expect(fake.seen.some((x) => x.method === 'POST')).toBe(false);
    }

    fake.reset();
    // Valid Go key
    const r = await srv.app.providers.connect({ base_url: `${fake.base}/inference/go`, key: fake.key });
    expect(r.provider).toMatchObject({
      service: 'opencode-go',
      format: 'anthropic',
      base_url: `${fake.base}/inference/go/anthropic`,
      sticky: true,
      missing: [],
    });
    expect(r.lines).toContain('ключ подошёл · лимиты Go: 5 ч 30%, неделя 15%, месяц 42%');
    expect(fake.seen.some((x) => x.method === 'POST')).toBe(false);

    // Catalog has DeepSeek V4.1 Flash with prices, 1M context, 384K output, low/high/max levels
    const cat = await srv.app.providers.catalog(r.provider.id, true);
    const ds = cat.models.find((m) => m.id === 'deepseek-v4.1-flash');
    expect(ds).toMatchObject({
      name: 'DeepSeek V4.1 Flash 1214',
      context: 1_000_000,
      output: 384_000,
      price: { input: 0.15, output: 0.6, cache_read: 0.003, cache_write: null },
      levels: ['low', 'high', 'max'],
    });
    expect(cat.models.some((m) => m.id === 'iceman-contributor-free' || m.id === 'jev-1.16' || m.id === 'text-embedding-3-small')).toBe(false);

    // Add DeepSeek V4.1 Flash and run model check (levels + cache) — every POST must carry one stable x-opencode-session
    await srv.app.providers.addModel(r.provider.id, { model: 'deepseek-v4.1-flash' });
    const from = fake.seen.length;
    const chk = await srv.app.providers.check(r.provider.id, { model: 'deepseek-v4.1-flash' });
    const mc = chk.provider.models[0].check!;
    expect(mc.ok).toBe(true);
    expect(mc.levels.map((l) => [l.level, l.ok])).toEqual([
      ['low', true],
      ['max', true],
    ]);
    expect(mc.cache).toEqual({ read: 4490, total: 4500 });
    const posts = fake.seen.slice(from).filter((x) => x.path === '/inference/go/anthropic/v1/messages');
    expect(posts.length).toBeGreaterThanOrEqual(4);
    const sessions = new Set(posts.map((x) => x.headers['x-opencode-session']));
    expect(sessions.size).toBe(1);
    expect([...sessions][0]).toMatch(/^qed-check-/);

    // m7: PATCH with { key, sticky: false } fails atomically — key in Credential Manager is NOT overwritten
    await expect(srv.app.providers.patch(r.provider.id, { key: fake.key2, sticky: false })).rejects.toThrow(/требует метку сессии/);
    expect(await ks.get(r.provider.id)).toBe(fake.key);
  });

  it('reads GET /api/providers/:id/usage with caching, coalescing, key-change race protection (M6), and consistent error codes + key scrubbing (m6)', async () => {
    const r = await srv.app.providers.connect({ base_url: `${fake.base}/inference/go`, key: fake.key });
    const pid = r.provider.id;
    fake.seen.length = 0;

    // Concurrent calls on empty cache coalesce into a single upstream GET
    const [c1, c2] = await Promise.all([
      fetch(`${srv.url}/api/providers/${pid}/usage`),
      fetch(`${srv.url}/api/providers/${pid}/usage`),
    ]);
    expect(c1.status).toBe(200);
    expect(c2.status).toBe(200);
    expect(fake.seen.filter((x) => x.path === '/inference/go/v1/usage')).toHaveLength(1);
    const j1 = (await c1.json()) as { windows: Array<{ kind: string; used: number }> };
    expect(j1.windows.map((w) => [w.kind, w.used])).toEqual([
      ['five_hour', 30],
      ['weekly', 15],
      ['monthly', 42],
    ]);

    // Cached second hit + explicit ?refresh=1
    await fetch(`${srv.url}/api/providers/${pid}/usage`);
    expect(fake.seen.filter((x) => x.path === '/inference/go/v1/usage')).toHaveLength(1);
    await fetch(`${srv.url}/api/providers/${pid}/usage?refresh=1`);
    expect(fake.seen.filter((x) => x.path === '/inference/go/v1/usage')).toHaveLength(2);

    // M6 race: slow usage fetch started under key A completes AFTER PATCH replaces key with key B → does NOT poison cache
    fake.usagePayloadByKey = {
      [fake.key]: { usage: { rolling: { status: 'ok', percent: 91, resetsAt: '2026-12-24T04:00:00.000Z' } } },
      [fake.key2]: { usage: { rolling: { status: 'ok', percent: 7, resetsAt: '2026-12-24T04:00:00.000Z' } } },
    };
    let releaseSlow!: () => void;
    let enteredSlow!: () => void;
    const enteredP = new Promise<void>((res) => (enteredSlow = res));
    fake.usageGate = () => {
      enteredSlow();
      return new Promise<void>((res) => (releaseSlow = res));
    };
    const slowFetch = fetch(`${srv.url}/api/providers/${pid}/usage?refresh=1`);
    await enteredP;
    await srv.app.providers.patch(pid, { key: fake.key2 });
    releaseSlow();
    await slowFetch;
    // Next cached read must fetch key2's usage (7%), never key1's stale 91%
    const afterSwap = await fetch(`${srv.url}/api/providers/${pid}/usage`);
    expect(afterSwap.status).toBe(200);
    const afterJson = (await afterSwap.json()) as { windows: Array<{ kind: string; used: number }> };
    expect(afterJson.windows[0].used).toBe(7);

    // m6: error statuses (403 EntitlementError vs generic 403 vs 401 vs 429 vs 500 vs bad JSON) and no raw key echoed
    await srv.app.providers.patch(pid, { key: fake.noSubKey });
    const eSub = await fetch(`${srv.url}/api/providers/${pid}/usage`);
    expect(eSub.status).toBe(403);
    const eSubText = await eSub.text();
    expect(eSubText).toMatch(/нет активной подписки/);
    expect(eSubText).not.toContain(fake.noSubKey);

    await srv.app.providers.patch(pid, { key: fake.forbiddenKey });
    const eForb = await fetch(`${srv.url}/api/providers/${pid}/usage`);
    expect(eForb.status).toBe(403);
    const eForbText = await eForb.text();
    expect(eForbText).toMatch(/ключ не подошёл/);
    expect(eForbText).not.toMatch(/нет активной подписки/);
    expect(eForbText).not.toContain(fake.forbiddenKey);

    await srv.app.providers.patch(pid, { key: 'oc_sk_invalid_000000' });
    const e401 = await fetch(`${srv.url}/api/providers/${pid}/usage`);
    expect(e401.status).toBe(401);
    expect(await e401.text()).not.toContain('oc_sk_invalid_000000');

    await srv.app.providers.patch(pid, { key: fake.key });
    fake.usageStatus = 429;
    expect((await fetch(`${srv.url}/api/providers/${pid}/usage`)).status).toBe(429);
    fake.usageStatus = 500;
    expect((await fetch(`${srv.url}/api/providers/${pid}/usage`)).status).toBe(502);
    fake.usageStatus = 200;
    fake.usageRawText = '<html>not json</html>';
    expect((await fetch(`${srv.url}/api/providers/${pid}/usage`)).status).toBe(502);
  });

  it('supports openai-chat and openai-responses fallbacks, validates checkOpenAi strictly (M7), preserves format in re-check and applyAi (M4), and invalidates usage on AI key change (M6)', async () => {
    // 1. Explicit /chat/completions connect + re-check + checkOpenAi edge cases
    const chat = await srv.app.providers.connect({ base_url: `${fake.base}/inference/go/openai/v1/chat/completions`, key: fake.key });
    expect(chat.provider).toMatchObject({ service: 'opencode-go', format: 'openai-chat', base_url: `${fake.base}/inference/go/openai/v1`, sticky: true });
    expect((await srv.app.providers.check(chat.provider.id, {})).provider.format).toBe('openai-chat');
    await srv.app.providers.addModel(chat.provider.id, { model: 'deepseek-v4.1-flash' });

    // M7: force stream=false even if user put stream: true in custom body
    await srv.app.providers.patch(chat.provider.id, { body: { stream: true } });
    const from = fake.seen.length;
    const okChk = await srv.app.providers.check(chat.provider.id, { model: 'deepseek-v4.1-flash' });
    expect(okChk.provider.models[0].check?.ok).toBe(true);
    expect(okChk.provider.models[0].check?.cache).toEqual({ read: 4490, total: 4500 });
    const sent = fake.seen.slice(from).filter((x) => x.path === '/inference/go/openai/v1/chat/completions');
    for (const r of sent) {
      expect(r.body?.stream).toBe(false);
      expect(r.headers['x-opencode-session']).toMatch(/^qed-check-/);
    }

    // M7: reject HTTP 200 HTML, error JSON, and SSE stream
    for (const mode of ['html200', 'error200', 'sse200'] as const) {
      fake.chatBehavior = mode;
      const bad = await srv.app.providers.check(chat.provider.id, { model: 'deepseek-v4.1-flash' });
      expect(bad.provider.models[0].check?.ok).toBe(false);
    }
    // M7: missing usage leaves cache undefined (not false 0/0 miss)
    fake.chatBehavior = 'noUsage';
    const noU = await srv.app.providers.check(chat.provider.id, { model: 'deepseek-v4.1-flash' });
    expect(noU.provider.models[0].check?.ok).toBe(true);
    expect(noU.provider.models[0].check?.cache).toBeUndefined();

    // prompt_cache_hit_tokens & retry after first cache miss
    fake.chatBehavior = 'hitTokensOnly';
    const hitOnly = await srv.app.providers.check(chat.provider.id, { model: 'deepseek-v4.1-flash' });
    expect(hitOnly.provider.models[0].check?.cache).toEqual({ read: 4480, total: 4500 });

    fake.reset();
    fake.chatBehavior = 'missThenHit';
    const retryHit = await srv.app.providers.check(chat.provider.id, { model: 'deepseek-v4.1-flash' });
    expect(retryHit.provider.models[0].check?.cache).toEqual({ read: 4490, total: 4500 });

    // 2. Explicit /responses connect + re-check + checkOpenAi JSON validation + cache
    fake.reset();
    const resp = await srv.app.providers.connect({ base_url: `${fake.base}/inference/go/openai/v1/responses`, key: fake.key });
    expect(resp.provider).toMatchObject({ service: 'opencode-go', format: 'openai-responses', base_url: `${fake.base}/inference/go/openai/v1`, sticky: true });
    expect((await srv.app.providers.check(resp.provider.id, {})).provider.format).toBe('openai-responses');
    await srv.app.providers.addModel(resp.provider.id, { model: 'deepseek-v4.1-flash' });
    const respChk = await srv.app.providers.check(resp.provider.id, { model: 'deepseek-v4.1-flash' });
    expect(respChk.provider.models[0].check?.ok).toBe(true);
    expect(respChk.provider.models[0].check?.cache).toEqual({ read: 4490, total: 4500 });

    // 3. M4 + M6: applyAi on existing openai-chat Go provider preserves format AND invalidates usage cache when key changes
    fake.usagePayloadByKey = {
      [fake.key]: { usage: { rolling: { status: 'ok', percent: 25, resetsAt: '2026-12-24T04:00:00.000Z' } } },
      [fake.key2]: { usage: { rolling: { status: 'ok', percent: 60, resetsAt: '2026-12-24T04:00:00.000Z' } } },
    };
    const uBefore = await srv.app.providers.usage(chat.provider.id);
    expect(uBefore.windows[0].used).toBe(25);
    nextDocs = {
      found: true,
      sources: ['https://opencode.ai/docs/console/go'],
      name: 'OpenCode Go',
      format: null,
      anthropic_base_url: null,
      openai_base_url: null,
      currency: 'USD',
      models: [{ id: 'gpt-6-luna', name: 'GPT-6 Luna', context: null, output: null, price: null, levels: ['high'], default_level: 'high' }],
      cache: 'auto',
      sticky_header: null,
      sticky_body_field: null,
      sticky: false,
      strict: null,
      notes: [],
      summary: ['добавил модель'],
      todo: [],
    };
    const job = srv.app.providers.startAi({ text: 'добавь gpt-6-luna и обнови ключ', provider: chat.provider.id, key: fake.key2 });
    for (let i = 0; i < 40; i++) {
      const cur = srv.app.providers.aiSetups().setups.find((s) => s.id === job.id);
      if (cur && cur.state !== 'running') break;
      await new Promise((res) => setTimeout(res, 10));
    }
    const updated = readProviders(settingsFile).find((p) => p.id === chat.provider.id)!;
    expect(updated.format).toBe('openai-chat');
    expect(updated.base_url).toBe(`${fake.base}/inference/go/openai/v1`);
    expect(updated.sticky).toBe(true);
    const uAfter = await srv.app.providers.usage(chat.provider.id);
    expect(uAfter.windows[0].used).toBe(60);
  });

  it('learn() on built-in Go preserves paths, catalog_url, key_url, usage_url, mandatory sticky, and does not hijack Console (M1); legacy service=null upgrades on check (m1)', async () => {
    const r = await srv.app.providers.connect({ base_url: `${fake.base}/inference/go/openai/v1/chat/completions`, key: fake.key });
    await srv.app.providers.addModel(r.provider.id, { model: 'deepseek-v4.1-flash' });
    // Apply docs with conflicting sticky_header and confirm via model check → triggers learn()
    nextDocs = {
      found: true,
      sources: ['https://opencode.ai/docs/console/go'],
      name: 'OpenCode Go',
      format: 'openai-chat',
      anthropic_base_url: null,
      openai_base_url: `${fake.base}/inference/go/openai/v1`,
      currency: 'USD',
      models: [{ id: 'deepseek-v4.1-flash', name: 'DeepSeek', context: 1_000_000, output: 384_000, price: null, levels: ['high'], default_level: 'high' }],
      cache: 'auto',
      sticky_header: 'x-wrong-header',
      sticky_body_field: null,
      notes: ['заметка из документации'],
    };
    srv.app.providers.startDocs(r.provider.id);
    for (let i = 0; i < 40; i++) {
      if (srv.app.providers.docsJob(r.provider.id).state !== 'running') break;
      await new Promise((res) => setTimeout(res, 10));
    }
    const chk = await srv.app.providers.check(r.provider.id, { model: 'deepseek-v4.1-flash' });
    expect(chk.provider.models[0].check?.ok).toBe(true);

    const saved = learnedServices({ QED_HOME: home }).find((s) => s.id === 'opencode-go')!;
    expect(saved).toMatchObject({
      paths: ['/inference/go'],
      format: 'anthropic',
      base_url: `${fake.base}/inference/go/anthropic`,
      openai_url: `${fake.base}/inference/go/openai/v1`,
      responses_url: `${fake.base}/inference/go/openai/v1`,
      catalog_url: `${fake.base}/inference/go/v1/models`,
      key_url: `${fake.base}/inference/go/v1/usage`,
      usage_url: `${fake.base}/inference/go/v1/usage`,
      models_dev: 'opencode-go',
      sticky: { headers: { 'x-opencode-session': '{session}' }, required: true },
    });
    // Console PAYG URL still resolves to `opencode`, not hijacked by learned `opencode-go`
    expect(serviceOfUrl(`${fake.base}/inference/anthropic`, { QED_HOME: home })?.id).toBe('opencode');
    expect(serviceOfUrl(`${fake.base}/inference/go`, { QED_HOME: home })?.id).toBe('opencode-go');

    // m1: legacy provider saved with service: null upgrades to opencode-go + sticky: true on checkConnection
    writeProviders(settingsFile, [
      {
        ...r.provider,
        id: 'legacy01',
        service: null,
        format: 'anthropic',
        base_url: `${fake.base}/inference/go/anthropic`,
        sticky: false,
      },
    ]);
    await ks.set('legacy01', fake.key);
    const upgraded = await srv.app.providers.check('legacy01', {});
    expect(upgraded.provider).toMatchObject({ service: 'opencode-go', sticky: true, format: 'anthropic' });
  });

  it('delivers stable, isolated x-opencode-session and strips/dedupes headers (M5, m3) across Claude Code, Codex, and Antigravity even if sticky=false', async () => {
    // Independent setup: create fresh Anthropic and OpenAI Chat Go providers right inside this test (m8)
    const anthProv = (await srv.app.providers.connect({ base_url: `${fake.base}/inference/go`, key: fake.key })).provider;
    const chatProv = (await srv.app.providers.connect({ base_url: `${fake.base}/inference/go/openai/v1/chat/completions`, key: fake.key })).provider;
    // Simulate hand-edited sticky: false and conflicting case-variant headers + internal x-qed-session in settings.json
    const all = readProviders(settingsFile);
    writeProviders(
      settingsFile,
      all.map((p) => ({
        ...p,
        sticky: false,
        headers: { 'X-OpenCode-Session': 'stale-user-value', 'x-qed-session': 'must-never-leak', 'X-Team': 'qed' },
      })),
    );

    // 1. Claude Code Anthropic through QED Bridge (T-417: passes x-qed-session, bridge injects x-opencode-session + X-Team and strips x-qed-session)
    const ccAnth = srv.app.providers.launchFor({ provider: anthProv.id, model: 'deepseek-v4.1-flash', name: 'Go' }, 'ses-cc-direct');
    if (!ccAnth || 'problem' in ccAnth) throw new Error(ccAnth?.problem ?? 'no launch');
    expect(ccAnth.env.ANTHROPIC_BASE_URL).toBe(`${srv.url}/llm/${anthProv.id}`);
    expect(ccAnth.env.ANTHROPIC_CUSTOM_HEADERS).toBe('x-qed-session: ses-cc-direct');

    const anthRes = await fetch(`${srv.url}/llm/${anthProv.id}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': fake.key, 'x-qed-session': 'ses-cc-direct' },
      body: JSON.stringify({ model: 'deepseek-v4.1-flash', max_tokens: 64, stream: false, messages: [{ role: 'user', content: 'hi' }] }),
    });
    expect(anthRes.status).toBe(200);
    expect(fake.seen.at(-1)?.headers['x-opencode-session']).toBe('ses-cc-direct');
    expect(fake.seen.at(-1)?.headers['x-qed-session']).toBeUndefined();
    expect(fake.seen.at(-1)?.headers['x-team']).toBe('qed');

    // 2. Claude Code through QED Bridge (openai-chat): M5 consistent session across differing headers + reasoning_content round-trip
    const ccBridge = srv.app.providers.launchFor({ provider: chatProv.id, model: 'deepseek-v4.1-flash', name: 'Go Chat' }, 'ses-cc-bridge');
    if (!ccBridge || 'problem' in ccBridge) throw new Error(ccBridge?.problem ?? 'no launch');
    expect(ccBridge.env.ANTHROPIC_CUSTOM_HEADERS).toBe('x-qed-session: ses-cc-bridge');

    // Turn 1: has BOTH x-claude-code-session-id (different after /clear) AND x-qed-session → x-qed-session wins
    const br1 = await fetch(`${srv.url}/llm/${chatProv.id}/v1/messages`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-api-key': fake.key,
        'x-claude-code-session-id': 'cc-after-clear',
        'x-qed-session': 'ses-cc-bridge',
      },
      body: JSON.stringify({ model: 'deepseek-v4.1-flash', max_tokens: 64, stream: false, messages: [{ role: 'user', content: 'hi' }] }),
    });
    expect(br1.status).toBe(200);
    const br1Json = (await br1.json()) as { content: Array<{ type: string; thinking?: string; signature?: string; text?: string }> };
    const thinkBlock = br1Json.content.find((b) => b.type === 'thinking');
    expect(thinkBlock?.thinking).toBe('Think Go');
    expect(thinkBlock?.signature).toMatch(/^qedb1\./);
    expect(fake.seen.at(-1)?.headers['x-opencode-session']).toBe('ses-cc-bridge');
    expect(fake.seen.at(-1)?.headers['x-qed-session']).toBeUndefined();
    expect(fake.seen.at(-1)?.headers['x-team']).toBe('qed');

    // Turn 2: auxiliary request without x-claude-code-session-id, carrying thinking block back → identical x-opencode-session and reasoning_content restored
    const br2 = await fetch(`${srv.url}/llm/${chatProv.id}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': fake.key, 'x-qed-session': 'ses-cc-bridge' },
      body: JSON.stringify({
        model: 'deepseek-v4.1-flash',
        max_tokens: 64,
        stream: false,
        messages: [
          { role: 'user', content: 'hi' },
          { role: 'assistant', content: br1Json.content },
          { role: 'user', content: 'next' },
        ],
      }),
    });
    expect(br2.status).toBe(200);
    const up2 = fake.seen.at(-1)!;
    expect(up2.headers['x-opencode-session']).toBe('ses-cc-bridge');
    const assistMsg = (up2.body?.messages as Array<{ role: string; reasoning_content?: string }>).find((m) => m.role === 'assistant');
    expect(assistMsg?.reasoning_content).toBe('Think Go');

    // 3. Codex through CodexRelay: M5 per-session URL `/codex/s/<sessionId>/responses` isolates two conversations even with no body metadata
    const cxA = await fetch(`${srv.url}/llm/${anthProv.id}/codex/s/ses-codex-A/responses`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${fake.key}` },
      body: JSON.stringify({
        model: 'deepseek-v4.1-flash',
        stream: true,
        input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hi A' }] }],
      }),
    });
    expect(cxA.status).toBe(200);
    expect(await cxA.text()).toContain('Go Responses OK');
    expect(fake.seen.at(-1)?.headers['x-opencode-session']).toBe('ses-codex-A');
    expect(fake.seen.at(-1)?.headers['x-qed-session']).toBeUndefined();

    const cxB = await fetch(`${srv.url}/llm/${anthProv.id}/codex/s/ses-codex-B/responses`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${fake.key}` },
      body: JSON.stringify({
        model: 'deepseek-v4.1-flash',
        stream: true,
        input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hi B' }] }],
        client_metadata: { session_id: 'transient-meta' },
      }),
    });
    expect(cxB.status).toBe(200);
    expect(fake.seen.at(-1)?.headers['x-opencode-session']).toBe('ses-codex-B');

    // 4. Antigravity through AgyBridge (Anthropic & OpenAI Chat): stable per-session x-opencode-session + no x-qed-session leak
    agyTargets.set('ses-agy-anth', { token: 'tok-agy-1', provider: anthProv.id, model: 'deepseek-v4.1-flash', effort: 'high' });
    const agyAnth = await fetch(`${srv.url}/llm/agy/ses-agy-anth/v1beta/models/gemini-4-neon:streamGenerateContent?alt=sse`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-goog-api-key': 'tok-agy-1' },
      body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: 'hi' }] }] }),
    });
    expect(agyAnth.status).toBe(200);
    expect(await agyAnth.text()).toContain('Go Anthropic OK');
    expect(fake.seen.at(-1)?.headers['x-opencode-session']).toBe('ses-agy-anth');
    expect(fake.seen.at(-1)?.headers['x-qed-session']).toBeUndefined();

    agyTargets.set('ses-agy-chat', { token: 'tok-agy-2', provider: chatProv.id, model: 'deepseek-v4.1-flash', effort: 'high' });
    const agyChat = await fetch(`${srv.url}/llm/agy/ses-agy-chat/v1beta/models/gemini-4-neon:streamGenerateContent?alt=sse`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-goog-api-key': 'tok-agy-2' },
      body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: 'hi' }] }] }),
    });
    expect(agyChat.status).toBe(200);
    expect(await agyChat.text()).toContain('Go Chat OK');
    expect(fake.seen.at(-1)?.headers['x-opencode-session']).toBe('ses-agy-chat');
    expect(fake.seen.at(-1)?.headers['x-qed-session']).toBeUndefined();
  });
});
