/**
 * A fake model service for the providers' tests (named *.test.ts so tsc keeps it out of dist; a smoke test inside), on
 * 127.0.0.1: `anthropic` — `GET /v1/models`, `POST /v1/messages` with `usage` and a cache that answers the second same
 * long request from the cache; `openai` — `GET /v1/models`, `POST /v1/chat/completions`. Keeps what it was sent.
 */
import { describe, expect, it } from 'vitest';
import http from 'node:http';

export interface FakeSent {
  method: string;
  path: string;
  headers: http.IncomingHttpHeaders;
  body: Record<string, unknown> | null;
}

export interface FakeService {
  base: string;
  sent: FakeSent[];
  /** the key it takes; another → 401 */
  key: string;
  /** levels the service refuses (`output_config.effort` or `thinking.type: disabled` → 'off') */
  refuse: Set<string>;
  /** models it lists */
  models: Array<Record<string, unknown>>;
  /** `GET /v1/models/<model>/endpoints` (T-141, OpenRouter's suppliers): the answer; null — 404 */
  endpoints: unknown;
  close(): Promise<void>;
}

export async function fakeService(kind: 'anthropic' | 'openai', o: { prefix?: string } = {}): Promise<FakeService> {
  const prefix = o.prefix ?? '';
  const seenPrompts = new Set<string>();
  const fake: FakeService = {
    base: '',
    sent: [],
    key: 'sk-test-key-0123456789',
    refuse: new Set(),
    models: [
      { id: 'deepseek-v4-flash', display_name: 'DeepSeek V4 Flash', context_length: 1048576, pricing: { prompt: '0.00000015', completion: '0.0000006' } },
      { id: 'text-embedding-3', display_name: 'Embedding' },
    ],
    endpoints: null,
    close: async () => undefined,
  };
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      let body: Record<string, unknown> | null = null;
      try {
        body = raw ? (JSON.parse(raw) as Record<string, unknown>) : null;
      } catch {
        body = null;
      }
      const url = new URL(req.url ?? '/', 'http://x');
      fake.sent.push({ method: req.method ?? '', path: url.pathname, headers: req.headers, body });
      const send = (status: number, json: unknown) => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(json));
      };
      const auth = req.headers.authorization === `Bearer ${fake.key}` || req.headers['x-api-key'] === fake.key;
      const p = url.pathname.startsWith(prefix) ? url.pathname.slice(prefix.length) : '/nope';
      if (p === '/v1/models' && req.method === 'GET') {
        if (!auth) return send(401, { error: { message: 'bad key' } });
        return send(200, { data: fake.models });
      }
      // OpenRouter's place of the key alone (T-141): 401 «User not found.» for a wrong one, the money left for a good one
      if (p === '/v1/key' && req.method === 'GET') {
        if (!auth) return send(401, { error: { message: 'User not found.', code: 401 } });
        return send(200, { data: { label: 'sk-test…', limit: 50, limit_remaining: 47.508258293, usage: 2.49 } });
      }
      if (p.startsWith('/v1/models/') && p.endsWith('/endpoints') && req.method === 'GET') {
        if (fake.endpoints === null) return send(404, { error: { message: 'Model not found', code: 404 } });
        return send(200, fake.endpoints);
      }
      if (kind === 'anthropic' && p === '/v1/messages' && req.method === 'POST') {
        if (!auth) return send(401, { type: 'error', error: { type: 'authentication_error', message: 'invalid x-api-key' } });
        const model = String(body?.model ?? '');
        if (!fake.models.some((m) => m.id === model)) return send(404, { type: 'error', error: { type: 'not_found_error', message: `model: ${model}` } });
        const thinking = (body?.thinking as { type?: string } | undefined)?.type;
        const effort = (body?.output_config as { effort?: string } | undefined)?.effort;
        const level = thinking === 'disabled' ? 'off' : effort;
        if (level && fake.refuse.has(level)) return send(400, { type: 'error', error: { type: 'invalid_request_error', message: `effort ${level} is not supported` } });
        const system = JSON.stringify(body?.system ?? '');
        const long = system.length > 10_000;
        const again = long && seenPrompts.has(system);
        if (long) seenPrompts.add(system);
        const input = long ? 4500 : 12;
        return send(200, {
          id: `msg_${fake.sent.length}`,
          type: 'message',
          role: 'assistant',
          model,
          content: [{ type: 'text', text: 'OK' }],
          stop_reason: 'end_turn',
          usage: { input_tokens: again ? 10 : input, output_tokens: 1, cache_read_input_tokens: again ? input - 10 : 0, cache_creation_input_tokens: 0 },
        });
      }
      if (kind === 'openai' && p === '/v1/chat/completions' && req.method === 'POST') {
        if (!auth) return send(401, { error: { message: 'bad key' } });
        return send(200, { id: 'c1', object: 'chat.completion', choices: [{ index: 0, message: { role: 'assistant', content: 'OK' } }], usage: { prompt_tokens: 12, completion_tokens: 1 } });
      }
      res.writeHead(404, { 'content-type': 'text/html' });
      res.end('<html>not found</html>');
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const port = (server.address() as { port: number }).port;
  fake.base = `http://127.0.0.1:${port}${prefix}`;
  fake.close = () => new Promise<void>((r) => server.close(() => r()));
  return fake;
}

describe('providers fakes', () => {
  it('the fake service answers its list with the key only', async () => {
    const f = await fakeService('anthropic');
    try {
      const ok = await fetch(`${f.base}/v1/models`, { headers: { 'x-api-key': f.key } });
      expect(ok.status).toBe(200);
      const no = await fetch(`${f.base}/v1/models`);
      expect(no.status).toBe(401);
    } finally {
      await f.close();
    }
  });
});
