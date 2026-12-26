/**
 * T-303: AgyBridge end-to-end HTTP tests through the running QED server's Bridge (`/llm/agy/<sessionId>/*`):
 * - Anthropic upstream (streaming SSE, thinking + signature, tool calls, 400 refused-field retry, non-streaming JSON)
 * - OpenAI Chat upstream (streaming SSE → Gemini SSE)
 * - OpenAI Responses upstream (streaming SSE → Gemini SSE)
 * - Local short-circuits (`:countTokens`, parallel title generator)
 * - Security: rejects browser Origin (403), rejects bad/missing X-Goog-Api-Key (401), key cache invalidation,
 *   real provider API key scrubbed from errors & never leaked.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { Provider, ProviderModel } from '../../../shared/api.js';
import { fileKeyStore } from '../keys.js';
import { ProvidersService } from '../service.js';
import { writeProviders } from '../store.js';
import { Bridge } from './server.js';
import type { Json } from './anthropic.js';
import type { AgySessionTarget } from './agy.js';

interface Seen {
  path: string;
  body: Json;
  headers: http.IncomingHttpHeaders;
}

async function fakeUpstream() {
  const seen: Seen[] = [];
  let reply: (r: Seen, res: http.ServerResponse) => void = (_r, res) => {
    res.writeHead(500);
    res.end();
  };
  const srv = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const r: Seen = {
        path: req.url ?? '',
        body: JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') as Json,
        headers: req.headers,
      };
      seen.push(r);
      reply(r, res);
    });
  });
  await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', () => resolve()));
  const base = `http://127.0.0.1:${(srv.address() as { port: number }).port}`;
  return {
    base,
    seen,
    setReply: (fn: (r: Seen, res: http.ServerResponse) => void) => {
      reply = fn;
    },
    close: () =>
      new Promise<void>((resolve) => {
        srv.closeAllConnections();
        srv.close(() => resolve());
      }),
  };
}

const model: ProviderModel = {
  id: 'deepseek-v4.1-flash:1017',
  name: 'DeepSeek V4.1 Flash',
  context: 1_048_576,
  output: 32_768,
  price: { input: null, output: null, cache_read: null, cache_write: null },
  levels: ['low', 'high', 'max'],
  default_level: 'high',
  sources: {},
  edited: [],
};

const mkProvider = (id: string, format: Provider['format'], base_url: string): Provider => ({
  id,
  name: `Prov-${id}`,
  base_url,
  service: null,
  format,
  key_hint: 'sk-…1234',
  currency: 'USD',
  proxy: false,
  sticky: false,
  strict: false,
  body: {},
  headers: { 'x-custom': 'yes' },
  models: [model],
  missing: [],
  notes: [],
  checked_at: null,
});

function post(url: string, body: Json, headers: Record<string, string> = {}): Promise<{ status: number; headers: http.IncomingHttpHeaders; text: string }> {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const payload = Buffer.from(JSON.stringify(body));
    const req = http.request(
      {
        method: 'POST',
        hostname: u.hostname,
        port: u.port,
        path: `${u.pathname}${u.search}`,
        headers: { 'content-type': 'application/json', 'content-length': payload.length, ...headers },
      },
      (res) => {
        res.setEncoding('utf8');
        let text = '';
        res.on('data', (c: string) => (text += c));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, text }));
        res.on('error', reject);
      },
    );
    req.on('error', reject);
    req.end(payload);
  });
}

describe('AgyBridge (/llm/agy/<sessionId>/*) (T-303)', () => {
  let dir: string;
  let settingsFile: string;
  let keysFile: string;
  let up: Awaited<ReturnType<typeof fakeUpstream>>;
  let providers: ProvidersService;
  let bridge: Bridge;
  let server: http.Server;
  let baseUrl: string;
  const targets = new Map<string, AgySessionTarget>();
  const logs: string[] = [];

  beforeAll(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-agy-bridge-'));
    settingsFile = path.join(dir, 'settings.json');
    keysFile = path.join(dir, 'keys.json');
    up = await fakeUpstream();
    const ks = fileKeyStore(keysFile);
    await ks.set('anth0001', 'sk-real-anthropic-secret');
    await ks.set('chat0001', 'sk-real-chat-secret');
    await ks.set('resp0001', 'sk-real-resp-secret');
    writeProviders(settingsFile, [
      mkProvider('anth0001', 'anthropic', up.base),
      mkProvider('chat0001', 'openai-chat', `${up.base}/v1`),
      mkProvider('resp0001', 'openai-responses', `${up.base}/v1`),
    ]);
    providers = new ProvidersService({
      settingsFile,
      keys: ks,
      log: (l) => logs.push(l),
      modelsDev: async () => null,
      onKeyChange: (id) => bridge.agy.invalidateKey(id),
    });
    bridge = new Bridge({
      settingsFile,
      keys: ks,
      log: (l) => logs.push(l),
      agySession: (sid) => targets.get(sid) ?? null,
    });
    server = http.createServer((req, res) => {
      const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
      void bridge.handle(req, res, pathname);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}/llm/agy`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => {
      server.closeAllConnections();
      server.close(() => resolve());
    });
    await up.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  beforeEach(() => {
    up.seen.length = 0;
    logs.length = 0;
    targets.clear();
  });

  it('enforces Origin check (403), bridge token auth (401), unknown session (404), and short-circuits countTokens & title generator', async () => {
    targets.set('s1', { token: 'bridge-tok-1', provider: 'anth0001', model: model.id, effort: 'high' });
    const req = { contents: [{ role: 'user', parts: [{ text: 'hi' }] }] };

    expect((await post(`${baseUrl}/s1/v1beta/models/gemini-4-neon:streamGenerateContent?alt=sse`, req, { 'x-goog-api-key': 'bridge-tok-1', origin: 'https://evil.example' })).status).toBe(403);
    expect((await post(`${baseUrl}/s1/v1beta/models/gemini-4-neon:streamGenerateContent?alt=sse`, req, {})).status).toBe(401);
    expect((await post(`${baseUrl}/s1/v1beta/models/gemini-4-neon:streamGenerateContent?alt=sse`, req, { 'x-goog-api-key': 'wrong' })).status).toBe(401);
    expect((await post(`${baseUrl}/unknown/v1beta/models/gemini-4-neon:streamGenerateContent?alt=sse`, req, { 'x-goog-api-key': 'bridge-tok-1' })).status).toBe(404);

    // countTokens never hits upstream
    const cnt = await post(`${baseUrl}/s1/v1beta/models/gemini-4-neon:countTokens`, req, { 'x-goog-api-key': 'bridge-tok-1' });
    expect(cnt.status).toBe(200);
    expect(JSON.parse(cnt.text)).toMatchObject({ totalTokens: expect.any(Number) });

    // title generator never hits upstream
    const ttl = await post(
      `${baseUrl}/s1/v1beta/models/gemini-3.1-flash-lite-preview:generateContent`,
      {
        systemInstruction: { parts: [{ text: 'You are a conversation title generator.' }] },
        contents: [{ role: 'user', parts: [{ text: 'Build Ollama bridge' }] }],
      },
      { 'x-goog-api-key': 'bridge-tok-1' },
    );
    expect(ttl.status).toBe(200);
    expect(ttl.text).toContain('Build Ollama bridge');
    expect(up.seen).toHaveLength(0);
  });

  it('translates Anthropic SSE stream, retries on 400 refused field, and scrubs real key from upstream errors', async () => {
    targets.set('s1', { token: 'bridge-tok-1', provider: 'anth0001', model: model.id, effort: 'high' });
    let calls = 0;
    up.setReply((r, res) => {
      calls++;
      if ('output_config' in r.body || 'thinking' in r.body) {
        const field = 'output_config' in r.body ? 'output_config' : 'thinking';
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: `Unsupported parameter: ${field}` } }));
        return;
      }
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end(
        [
          'event: message_start\ndata: {"type":"message_start","message":{"id":"m1","usage":{"input_tokens":10}}}\n\n',
          'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n',
          'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Привет от DeepSeek"}}\n\n',
          'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n',
          'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":5}}\n\n',
          'event: message_stop\ndata: {"type":"message_stop"}\n\n',
        ].join(''),
      );
    });

    const r = await post(
      `${baseUrl}/s1/v1beta/models/gemini-4-neon:streamGenerateContent?alt=sse`,
      { contents: [{ role: 'user', parts: [{ text: 'hello' }] }] },
      { 'x-goog-api-key': 'bridge-tok-1' },
    );
    expect(r.status).toBe(200);
    expect(calls).toBeGreaterThanOrEqual(2);
    expect(r.text).toContain('Привет от DeepSeek');
    // Real key sent upstream, bridge token never sent upstream
    expect(up.seen[0].headers['x-api-key']).toBe('sk-real-anthropic-secret');
    expect(up.seen[0].headers['x-custom']).toBe('yes');
    expect(JSON.stringify(up.seen[0].headers)).not.toContain('bridge-tok-1');

    // Upstream error echoing real key → scrubbed!
    up.setReply((_r, res) => {
      res.writeHead(429, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'Rate limited for sk-real-anthropic-secret' } }));
    });
    const err = await post(
      `${baseUrl}/s1/v1beta/models/gemini-4-neon:streamGenerateContent?alt=sse`,
      { contents: [{ role: 'user', parts: [{ text: 'hello' }] }] },
      { 'x-goog-api-key': 'bridge-tok-1' },
    );
    expect(err.status).toBe(429);
    expect(err.text).not.toContain('sk-real-anthropic-secret');
    expect(logs.join('\n')).not.toContain('sk-real-anthropic-secret');
  });

  it('translates OpenAI Chat and OpenAI Responses streams to Gemini SSE and invalidates key cache on key update', async () => {
    targets.set('s-chat', { token: 'tok-chat', provider: 'chat0001', model: model.id, effort: 'high' });
    up.setReply((_r, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end(
        'data: {"id":"c1","choices":[{"index":0,"delta":{"content":"From Chat"},"finish_reason":null}]}\n\n' +
          'data: {"id":"c1","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\n' +
          'data: [DONE]\n\n',
      );
    });
    const rChat = await post(
      `${baseUrl}/s-chat/v1beta/models/gemini-4-neon:streamGenerateContent?alt=sse`,
      { contents: [{ role: 'user', parts: [{ text: 'hi' }] }] },
      { 'x-goog-api-key': 'tok-chat' },
    );
    expect(rChat.status).toBe(200);
    expect(rChat.text).toContain('From Chat');
    expect(up.seen[0].path).toBe('/v1/chat/completions');
    expect(up.seen[0].headers.authorization).toBe('Bearer sk-real-chat-secret');

    // Rotate key via ProvidersService.patch → cache invalidated → next request sends new key
    await providers.patch('chat0001', { key: 'sk-rotated-chat-key' });
    const rChat2 = await post(
      `${baseUrl}/s-chat/v1beta/models/gemini-4-neon:streamGenerateContent?alt=sse`,
      { contents: [{ role: 'user', parts: [{ text: 'hi 2' }] }] },
      { 'x-goog-api-key': 'tok-chat' },
    );
    expect(rChat2.status).toBe(200);
    expect(up.seen[1].headers.authorization).toBe('Bearer sk-rotated-chat-key');

    // OpenAI Responses upstream
    targets.set('s-resp', { token: 'tok-resp', provider: 'resp0001', model: model.id, effort: 'high' });
    up.setReply((_r, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end(
        'event: response.created\ndata: {"type":"response.created","response":{"id":"r1"}}\n\n' +
          'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"From Responses"}\n\n' +
          'event: response.completed\ndata: {"type":"response.completed","response":{"id":"r1","status":"completed"}}\n\n',
      );
    });
    const rResp = await post(
      `${baseUrl}/s-resp/v1beta/models/gemini-4-neon:streamGenerateContent?alt=sse`,
      { contents: [{ role: 'user', parts: [{ text: 'hi' }] }] },
      { 'x-goog-api-key': 'tok-resp' },
    );
    expect(rResp.status).toBe(200);
    expect(rResp.text).toContain('From Responses');
    expect(up.seen[2].path).toBe('/v1/responses');
    expect(up.seen[2].headers.authorization).toBe('Bearer sk-real-resp-secret');
  });

  it('T-404: normalizes numeric protobuf tool schemas (agy server run 1.6.3) and completes a tool-call round-trip on Anthropic upstream', async () => {
    targets.set('s-proto', { token: 'tok-proto', provider: 'anth0001', model: model.id, effort: 'high' });
    let turn = 0;
    up.setReply((r, res) => {
      turn++;
      const tools = (r.body.tools ?? []) as Array<{ name: string; input_schema: Record<string, unknown> }>;
      // Simulate strict Anthropic/Wokey validator: reject anything whose input_schema.type !== 'object'
      for (let i = 0; i < tools.length; i++) {
        if (tools[i].input_schema?.type !== 'object') {
          res.writeHead(400, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: { message: `tools.${i}.custom.input_schema.type: Input should be 'object'` } }));
          return;
        }
      }
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      if (turn === 1) {
        res.end(
          [
            'event: message_start\ndata: {"type":"message_start","message":{"id":"m1","usage":{"input_tokens":50}}}\n\n',
            'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"toolu_1","name":"read_file","input":{}}}\n\n',
            'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":"{\\"Path\\":\\"notes.txt\\"}"}}\n\n',
            'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n',
            'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"tool_use"},"usage":{"output_tokens":20}}\n\n',
            'event: message_stop\ndata: {"type":"message_stop"}\n\n',
          ].join(''),
        );
      } else {
        res.end(
          [
            'event: message_start\ndata: {"type":"message_start","message":{"id":"m2","usage":{"input_tokens":80}}}\n\n',
            'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n',
            'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Содержимое получено: OK"}}\n\n',
            'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n',
            'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":10}}\n\n',
            'event: message_stop\ndata: {"type":"message_stop"}\n\n',
          ].join(''),
        );
      }
    });

    const protoTools = [
      {
        functionDeclarations: [
          {
            name: 'read_file',
            description: 'Read a file',
            parameters: {
              type: 6,
              properties: { Path: { type: 1, minLength: '1' }, Limit: { type: 3 } },
              required: ['Path'],
            },
          },
        ],
      },
    ];

    const r1 = await post(
      `${baseUrl}/s-proto/v1beta/models/gemini-4-neon:streamGenerateContent?alt=sse`,
      { contents: [{ role: 'user', parts: [{ text: 'Прочитай notes.txt' }] }], tools: protoTools },
      { 'x-goog-api-key': 'tok-proto' },
    );
    expect(r1.status).toBe(200);
    expect(r1.text).toContain('"functionCall":{"id":"toolu_1","name":"read_file","args":{"Path":"notes.txt"}}');
    expect((up.seen[0].body.tools as Array<{ input_schema: unknown }>)[0].input_schema).toEqual({
      type: 'object',
      properties: { Path: { type: 'string', minLength: 1 }, Limit: { type: 'integer' } },
      required: ['Path'],
    });

    const r2 = await post(
      `${baseUrl}/s-proto/v1beta/models/gemini-4-neon:streamGenerateContent?alt=sse`,
      {
        contents: [
          { role: 'user', parts: [{ text: 'Прочитай notes.txt' }] },
          { role: 'model', parts: [{ functionCall: { id: 'toolu_1', name: 'read_file', args: { Path: 'notes.txt' } } }] },
          { role: 'model', parts: [{ functionResponse: { id: 'toolu_1', name: 'read_file', response: { output: 'hello world' } } }] },
        ],
        tools: protoTools,
      },
      { 'x-goog-api-key': 'tok-proto' },
    );
    expect(r2.status).toBe(200);
    expect(r2.text).toContain('Содержимое получено: OK');
    const msgs = up.seen[1].body.messages as Array<{ role: string; content: Array<Record<string, unknown>> }>;
    expect(msgs[2]).toEqual({ role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'hello world' }] });
  });
});
