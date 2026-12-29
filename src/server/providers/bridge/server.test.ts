/**
 * T-139: the translator in the running server — `POST /llm/<provider>/v1/messages` through http.ts to a fake service
 * of the OpenAI formats on 127.0.0.1 (no network, no Claude Code): the stream both ways, the key passed on, the
 * provider's own fields, a refused field left out and learned, the refusals of the service in Anthropic's shape, the
 * client gone → the service's request gone, and a session's variables pointing at the translator.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { Provider, ProviderModel } from '../../../shared/api.js';
import { startServer, type RunningServer } from '../../serve.js';
import { fileKeyStore } from '../keys.js';
import { ProvidersService } from '../service.js';
import { writeProviders } from '../store.js';
import { decodeCarry, encodeCarry, type Json } from './anthropic.js';
import { SseReader } from './sse.js';

type Reply = (req: { path: string; body: Json; headers: http.IncomingHttpHeaders }, res: http.ServerResponse) => void;

interface Fake {
  base: string;
  seen: { path: string; body: Json; headers: http.IncomingHttpHeaders }[];
  reply: Reply;
  closed: number;
  close(): Promise<void>;
}

async function fakeOpenAi(): Promise<Fake> {
  const fake: Fake = { base: '', seen: [], reply: () => undefined, closed: 0, close: async () => undefined };
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') as Json;
      const r = { path: req.url ?? '', body, headers: req.headers };
      fake.seen.push(r);
      res.on('close', () => {
        if (!res.writableFinished) fake.closed++;
      });
      fake.reply(r, res);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  fake.base = `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`;
  fake.close = () =>
    new Promise<void>((resolve) => {
      server.closeAllConnections();
      server.close(() => resolve());
    });
  return fake;
}

const sse = (res: http.ServerResponse, data: unknown, event?: string) => res.write(`${event ? `event: ${event}\n` : ''}data: ${JSON.stringify(data)}\n\n`);
const chunk = (delta: Json, extra: Json = {}) => ({ id: 'c', object: 'chat.completion.chunk', choices: [{ index: 0, delta, ...extra }] });

const model: ProviderModel = {
  id: 'fake-model',
  name: 'Fake Model',
  context: 128_000,
  output: 8_000,
  price: { input: 1, output: 2, cache_read: 0.1, cache_write: null },
  levels: ['off', 'low', 'medium', 'high'],
  default_level: 'medium',
  sources: {},
  edited: [],
};

const provider = (over: Partial<Provider>): Provider => ({
  id: 'chat0001',
  name: 'Фейк Chat',
  base_url: '',
  service: null,
  format: 'openai-chat',
  key_hint: 'sk-…test',
  currency: 'USD',
  proxy: false,
  sticky: true,
  strict: false,
  body: { safe_prompt: false },
  headers: { 'x-team': 'qed' },
  models: [model],
  missing: [],
  notes: [],
  checked_at: null,
  ...over,
});

/** Claude Code's request, in short. */
const ask = (over: Json = {}): Json => ({
  model: 'fake-model',
  max_tokens: 32000,
  stream: true,
  thinking: { type: 'adaptive' },
  output_config: { effort: 'xhigh' },
  system: [{ type: 'text', text: 'You are a Claude agent.' }],
  tools: [{ name: 'Read', description: 'Reads', input_schema: { type: 'object', properties: { file_path: { type: 'string' } }, required: ['file_path'] } }],
  messages: [{ role: 'user', content: 'read a.txt' }],
  ...over,
});

interface Answer {
  status: number;
  headers: http.IncomingHttpHeaders;
  events: { event: string | null; data: Json }[];
  json: Json | null;
}

function post(url: string, body: Json, headers: Record<string, string> = { 'x-api-key': 'sk-provider-key' }, signal?: AbortSignal): Promise<Answer> {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const payload = Buffer.from(JSON.stringify(body));
    const req = http.request({ method: 'POST', hostname: u.hostname, port: u.port, path: u.pathname + u.search, headers: { 'content-type': 'application/json', 'content-length': payload.length, 'x-claude-code-session-id': 'sess-7', ...headers }, signal }, (res) => {
      res.setEncoding('utf8');
      const events: Answer['events'] = [];
      const reader = new SseReader((e) => events.push({ event: e.event, data: JSON.parse(e.data) as Json }));
      let text = '';
      res.on('data', (c: string) => {
        text += c;
        reader.push(c);
      });
      res.on('end', () => {
        reader.end();
        let json: Json | null = null;
        if (String(res.headers['content-type']).includes('json')) json = JSON.parse(text) as Json;
        resolve({ status: res.statusCode ?? 0, headers: res.headers, events, json });
      });
      res.on('error', reject);
    });
    req.on('error', reject);
    req.end(payload);
  });
}

/** The message the events add up to. */
function fold(events: Answer['events']): Json {
  const content: Json[] = [];
  let stop: unknown = null;
  let usage: unknown = null;
  const json = new Map<number, string>();
  for (const { data } of events) {
    if (data.type === 'content_block_start') content[data.index as number] = { ...(data.content_block as Json) };
    else if (data.type === 'content_block_delta') {
      const b = content[data.index as number];
      const d = data.delta as Json;
      if (d.type === 'text_delta') b.text = String(b.text) + String(d.text);
      if (d.type === 'thinking_delta') b.thinking = String(b.thinking) + String(d.thinking);
      if (d.type === 'signature_delta') b.signature = d.signature;
      if (d.type === 'input_json_delta') json.set(data.index as number, (json.get(data.index as number) ?? '') + String(d.partial_json));
    } else if (data.type === 'content_block_stop' && content[data.index as number].type === 'tool_use') content[data.index as number].input = JSON.parse(json.get(data.index as number) || '{}');
    else if (data.type === 'message_delta') {
      stop = (data.delta as Json).stop_reason;
      usage = data.usage;
    }
  }
  return { content, stop, usage };
}

describe('the translator in the server (T-139)', () => {
  let home: string;
  let settings: string;
  let srv: RunningServer;
  let fake: Fake;
  const logs: string[] = [];
  let llm: string;

  beforeAll(async () => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-bridge-'));
    settings = path.join(home, 'settings.json');
    fake = await fakeOpenAi();
    writeProviders(settings, [
      provider({ base_url: fake.base }),
      provider({ id: 'resp0001', name: 'Фейк Responses', format: 'openai-responses', base_url: fake.base, service: 'openai', sticky: true, body: {}, headers: {} }),
      provider({ id: 'anth0001', name: 'Anthropic-вид', format: 'anthropic', base_url: fake.base.replace(/\/v1$/, '') }),
      provider({ id: 'noft0001', name: 'Без формата', format: null, base_url: 'https://x.example' }),
    ]);
    srv = await startServer({
      root: null,
      port: 0,
      staticDir: null,
      recentFile: path.join(home, 'recent.json'),
      settingsFile: settings,
      log: (l) => void logs.push(l),
      watch: false,
      providers: new ProvidersService({ settingsFile: settings, log: (l) => void logs.push(l), keys: fileKeyStore(path.join(home, 'keys.json')), modelsDev: async () => null, keyCommand: (id) => `qed-test-key ${id}` }),
    });
    llm = `${srv.url}/llm`;
  });
  afterAll(async () => {
    await srv.close();
    await fake.close();
    fs.rmSync(home, { recursive: true, force: true });
  });
  beforeEach(() => {
    fake.seen.length = 0;
    logs.length = 0;
  });

  it('Chat: a tool call streamed back as Anthropic’s, the key passed on, the provider’s fields and the session’s stickiness, the level kept to the model', async () => {
    fake.reply = (_r, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      sse(res, chunk({ role: 'assistant', reasoning_content: 'Hmm.' }));
      sse(res, chunk({ tool_calls: [{ index: 0, id: 'call_a', type: 'function', function: { name: 'Read', arguments: '{"file_path":' } }] }));
      sse(res, chunk({ tool_calls: [{ index: 0, function: { arguments: '"a.txt"}' } }] }));
      sse(res, chunk({}, { finish_reason: 'tool_calls' }));
      sse(res, { id: 'c', choices: [], usage: { prompt_tokens: 3000, completion_tokens: 12, prompt_tokens_details: { cached_tokens: 2048 } } });
      res.end('data: [DONE]\n\n');
    };
    const a = await post(`${llm}/chat0001/v1/messages?beta=true`, ask());
    expect(a.status).toBe(200);
    expect(a.headers['content-type']).toMatch(/text\/event-stream/);
    expect(a.events[0].event).toBe('message_start');
    expect(a.events.at(-1)?.event).toBe('message_stop');
    const m = fold(a.events);
    expect((m.content as Json[]).map((b) => b.type)).toEqual(['thinking', 'tool_use']);
    expect((m.content as Json[])[1]).toEqual({ type: 'tool_use', id: 'call_a', name: 'Read', input: { file_path: 'a.txt' } });
    expect(m.stop).toBe('tool_use');
    expect(m.usage).toEqual({ input_tokens: 952, output_tokens: 12, cache_read_input_tokens: 2048, cache_creation_input_tokens: 0 });
    const sent = fake.seen[0];
    expect(sent.path).toBe('/v1/chat/completions');
    expect(sent.headers.authorization).toBe('Bearer sk-provider-key');
    expect(sent.headers['x-team']).toBe('qed');
    expect(sent.headers['x-session-id']).toBe('sess-7');
    expect(sent.headers['x-api-key']).toBeUndefined();
    // the answer's length kept to the model's, xhigh → its deepest level, the person's own field merged
    expect(sent.body).toMatchObject({ model: 'fake-model', stream: true, max_tokens: 8000, reasoning_effort: 'high', safe_prompt: false });
    expect((sent.body.messages as Json[])[0]).toEqual({ role: 'system', content: 'You are a Claude agent.' });

    // the next turn: the reasoning back in its field, the result as a tool message
    fake.reply = (_r, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      sse(res, chunk({ content: 'Done reading.' }, { finish_reason: 'stop' }));
      res.end('data: [DONE]\n\n');
    };
    const thinking = (m.content as Json[])[0];
    const b = await post(`${llm}/chat0001/v1/messages`, ask({ messages: [{ role: 'user', content: 'read a.txt' }, { role: 'assistant', content: m.content }, { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'call_a', content: 'hello' }] }] }));
    expect(fold(b.events)).toMatchObject({ content: [{ type: 'text', text: 'Done reading.' }], stop: 'end_turn' });
    const msgs = fake.seen[1].body.messages as Json[];
    expect(msgs[2]).toMatchObject({ role: 'assistant', reasoning_content: 'Hmm.', tool_calls: [{ id: 'call_a' }] });
    expect(msgs[3]).toEqual({ role: 'tool', tool_call_id: 'call_a', content: 'hello' });
    expect(decodeCarry(thinking.signature)).toEqual({ src: 'chat0001/fake-model', rf: 'reasoning_content' });
  });

  it('the reasoning of another provider or model is not sent: it would be refused there', async () => {
    fake.reply = (_r, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      sse(res, chunk({ content: 'ok' }, { finish_reason: 'stop' }));
      res.end('data: [DONE]\n\n');
    };
    const foreign = { type: 'thinking', thinking: 'theirs', signature: encodeCarry({ src: 'other001/fake-model', rf: 'reasoning_content' }) };
    await post(`${llm}/chat0001/v1/messages`, ask({ messages: [{ role: 'user', content: 'a' }, { role: 'assistant', content: [foreign, { type: 'text', text: 'b' }] }, { role: 'user', content: 'c' }] }));
    expect((fake.seen[0].body.messages as Json[])[2]).toEqual({ role: 'assistant', content: 'b' });
  });

  it('a field of the person’s own the service refuses goes too; the key the service repeats never reaches the log or Claude Code', async () => {
    // a provider of its own: what the service refused is learned per provider and model
    writeProviders(settings, [
      provider({ base_url: fake.base }),
      provider({ id: 'chat0002', base_url: fake.base, body: { temperature: 0.1 } }),
      provider({ id: 'resp0001', name: 'Фейк Responses', format: 'openai-responses', base_url: fake.base, service: 'openai', sticky: true, body: {}, headers: {} }),
      provider({ id: 'anth0001', name: 'Anthropic-вид', format: 'anthropic', base_url: 'https://x.example' }),
      provider({ id: 'giga0001', name: 'GigaChat', service: 'gigachat', base_url: fake.base }),
    ]);
    try {
      fake.reply = (r, res) => {
        if ('top_p' in r.body) {
          res.writeHead(400, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: { message: "Unsupported parameter: 'top_p' is not supported with this model." } }));
          return;
        }
        if ('temperature' in r.body) {
          res.writeHead(400, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: { message: 'Unsupported value: temperature' } }));
          return;
        }
        res.writeHead(401, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'Invalid API key: sk-provider-key-secret-0001' } }));
      };
      const a = await post(`${llm}/chat0002/v1/messages`, ask({ top_p: 0.5 }), { 'x-api-key': 'sk-provider-key-secret-0001' });
      expect(fake.seen.map((s) => ['top_p' in s.body, 'temperature' in s.body])).toEqual([
        [true, true],
        [false, true],
        [false, false],
      ]);
      expect(a.status).toBe(401);
      expect(JSON.stringify(a.json)).not.toContain('sk-provider-key-secret-0001');
      expect(JSON.stringify(a.json)).toContain('…0001');
      expect(logs.join('\n')).not.toContain('sk-provider-key-secret-0001');
      // GigaChat the translator cannot take: its key goes nowhere
      const g = await post(`${llm}/giga0001/v1/messages`, ask());
      expect(g.status).toBe(400);
      expect(fake.seen).toHaveLength(3);
    } finally {
      writeProviders(settings, [
        provider({ base_url: fake.base }),
        provider({ id: 'resp0001', name: 'Фейк Responses', format: 'openai-responses', base_url: fake.base, service: 'openai', sticky: true, body: {}, headers: {} }),
        provider({ id: 'anth0001', name: 'Anthropic-вид', format: 'anthropic', base_url: fake.base.replace(/\/v1$/, '') }),
        provider({ id: 'noft0001', name: 'Без формата', format: null, base_url: 'https://x.example' }),
      ]);
    }
  });

  it('a body that ends without the answer’s end — an error, not an answer; a broken JSON event — an error', async () => {
    fake.reply = (_r, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      sse(res, chunk({ tool_calls: [{ index: 0, id: 'c', function: { name: 'Read', arguments: '{"file_pa' } }] }));
      res.end();
    };
    const a = await post(`${llm}/chat0001/v1/messages`, ask());
    expect(a.events.at(-1)?.data).toMatchObject({ type: 'error', error: { message: expect.stringMatching(/оборвался до конца/) } });
    expect(a.events.some((e) => e.data.type === 'content_block_start' && (e.data.content_block as Json).type === 'tool_use')).toBe(false);
    fake.reply = (_r, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write('data: {"choices":[{"index":0,"delta":{"content":"x"}\n\n');
      res.end('data: [DONE]\n\n');
    };
    const b = await post(`${llm}/chat0001/v1/messages`, ask());
    expect(b.events.at(-1)?.data).toMatchObject({ type: 'error', error: { message: expect.stringMatching(/не читается как JSON/) } });
  });

  it('Responses: a whole failed response and a failed stream with an overflowing prompt — refusals, the latter for Claude Code to compact', async () => {
    fake.reply = (_r, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ id: 'r', status: 'failed', error: { code: 'server_error', message: 'went wrong' }, output: [] }));
    };
    const a = await post(`${llm}/resp0001/v1/messages`, ask({ stream: false }));
    expect(a.status).toBe(500);
    expect((a.json!.error as Json).message).toMatch(/went wrong/);
    fake.reply = (_r, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      sse(res, { type: 'response.created', response: { id: 'r' } }, 'response.created');
      sse(res, { type: 'response.failed', response: { status: 'failed', error: { code: 'context_length_exceeded', message: 'Your input exceeds the context window of this model.' } } }, 'response.failed');
      res.end();
    };
    const b = await post(`${llm}/resp0001/v1/messages`, ask());
    expect(b.events.at(-1)?.data).toEqual({ type: 'error', error: { type: 'invalid_request_error', message: 'prompt is too long: Your input exceeds the context window of this model.' } });
  });

  it('Responses: the reasoning item rides back encrypted before its call; no stream asked — one message', async () => {
    fake.reply = (r, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const back = (r.body.input as Json[]).some((i) => i.type === 'function_call_output');
      sse(res, { type: 'response.created', response: { id: 'resp' } }, 'response.created');
      if (!back) {
        sse(res, { type: 'response.output_item.done', output_index: 0, item: { type: 'reasoning', id: 'rs_1', summary: [], encrypted_content: 'ENC' } }, 'response.output_item.done');
        sse(res, { type: 'response.output_item.added', output_index: 1, item: { type: 'function_call', id: 'fc_1', call_id: 'call_r', name: 'Read', arguments: '' } }, 'response.output_item.added');
        sse(res, { type: 'response.function_call_arguments.delta', item_id: 'fc_1', output_index: 1, delta: '{"file_path":"b"}' }, 'response.function_call_arguments.delta');
        sse(res, { type: 'response.output_item.done', output_index: 1, item: { type: 'function_call', id: 'fc_1', call_id: 'call_r', name: 'Read' } }, 'response.output_item.done');
      } else sse(res, { type: 'response.output_text.delta', item_id: 'm', output_index: 0, delta: 'ok' }, 'response.output_text.delta');
      sse(res, { type: 'response.completed', response: { status: 'completed', usage: { input_tokens: 100, output_tokens: 5, input_tokens_details: { cached_tokens: 0 } } } }, 'response.completed');
      res.end();
    };
    const a = await post(`${llm}/resp0001/v1/messages`, ask({ stream: false }));
    expect(a.status).toBe(200);
    expect(a.json).toMatchObject({ type: 'message', role: 'assistant', model: 'fake-model', stop_reason: 'tool_use' });
    const content = a.json!.content as Json[];
    expect(content.map((b) => b.type)).toEqual(['tool_use', 'thinking']);
    const sent = fake.seen[0];
    expect(sent.path).toBe('/v1/responses');
    // OpenAI's stickiness of the known service: prompt_cache_key from the session's id
    expect(sent.body).toMatchObject({ store: false, include: ['reasoning.encrypted_content'], instructions: 'You are a Claude agent.', reasoning: { effort: 'high' }, prompt_cache_key: 'sess-7', max_output_tokens: 8000 });
    // Claude Code puts the thinking first: the item still goes right before its call
    await post(`${llm}/resp0001/v1/messages`, ask({ messages: [{ role: 'user', content: 'read b' }, { role: 'assistant', content: [content[1], content[0]] }, { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'call_r', content: 'B' }] }] }));
    const input = fake.seen[1].body.input as Json[];
    expect(input.map((i) => i.type ?? i.role)).toEqual(['user', 'reasoning', 'function_call', 'function_call_output']);
    expect(input[1]).toEqual({ type: 'reasoning', summary: [], encrypted_content: 'ENC' });
  });

  it('a field the service refuses: left out, the request sent again, the next one goes without it at once', async () => {
    fake.reply = (r, res) => {
      if ('temperature' in r.body) {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: "Unsupported parameter: 'temperature' is not supported with this model.", type: 'invalid_request_error' } }));
        return;
      }
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      sse(res, chunk({ content: 'fine' }, { finish_reason: 'stop' }));
      res.end('data: [DONE]\n\n');
    };
    const a = await post(`${llm}/chat0001/v1/messages`, ask({ temperature: 0.5 }));
    expect(fold(a.events)).toMatchObject({ content: [{ type: 'text', text: 'fine' }] });
    expect(fake.seen.map((s) => 'temperature' in s.body)).toEqual([true, false]);
    expect(logs.some((l) => l.includes('не принимает поле «temperature»'))).toBe(true);
    await post(`${llm}/chat0001/v1/messages`, ask({ temperature: 0.5 }));
    expect(fake.seen).toHaveLength(3);
    expect('temperature' in fake.seen[2].body).toBe(false);
  });

  it('the service’s refusals in Anthropic’s shape: the rate with its wait, a prompt too long for Claude Code to compact', async () => {
    fake.reply = (_r, res) => {
      res.writeHead(429, { 'content-type': 'application/json', 'retry-after': '7' });
      res.end(JSON.stringify({ error: { message: 'Rate limit reached' } }));
    };
    const a = await post(`${llm}/chat0001/v1/messages`, ask());
    expect(a.status).toBe(429);
    expect(a.headers['retry-after']).toBe('7');
    expect(a.json).toEqual({ type: 'error', error: { type: 'rate_limit_error', message: 'Фейк Chat: Rate limit reached' } });
    fake.reply = (_r, res) => {
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: "This model's maximum context length is 128000 tokens.", code: 'context_length_exceeded' } }));
    };
    const b = await post(`${llm}/chat0001/v1/messages`, ask());
    expect(b.status).toBe(400);
    expect((b.json!.error as Json).message).toMatch(/^prompt is too long: /);
  });

  it('a break inside the stream: an error event after what came', async () => {
    fake.reply = (_r, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      sse(res, chunk({ content: 'part' }));
      sse(res, { error: { message: 'upstream overloaded', code: 503 } });
      res.end();
    };
    const a = await post(`${llm}/chat0001/v1/messages`, ask());
    expect(a.status).toBe(200);
    const last = a.events.at(-1)!;
    expect(last.event).toBe('error');
    expect(last.data).toEqual({ type: 'error', error: { type: 'overloaded_error', message: 'Фейк Chat: upstream overloaded' } });
  });

  it('Claude Code goes (Esc): the service’s request goes too', async () => {
    let started!: () => void;
    const begun = new Promise<void>((r) => (started = r));
    fake.reply = (_r, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      sse(res, chunk({ content: 'slow…' }));
      started();
    };
    const ctl = new AbortController();
    const going = post(`${llm}/chat0001/v1/messages`, ask(), undefined, ctl.signal).catch(() => null);
    await begun;
    ctl.abort();
    await going;
    const until = Date.now() + 5000;
    while (fake.closed === 0 && Date.now() < until) await new Promise((r) => setTimeout(r, 20));
    expect(fake.closed).toBe(1);
  });

  it('refusals before the service: a page of a site, no key, a token of Anthropic, a provider gone or without format; the address check and the estimate', async () => {
    const err = async (url: string, headers: Record<string, string>, status: number, words: RegExp) => {
      const a = await post(url, ask(), headers);
      expect(a.status).toBe(status);
      expect(((a.json?.error as Json) ?? {}).message).toMatch(words);
    };
    await err(`${llm}/chat0001/v1/messages`, { 'x-api-key': 'k', origin: 'https://evil.example' }, 403, /только от Claude Code/);
    await err(`${llm}/chat0001/v1/messages`, {}, 401, /ключ не пришёл/);
    await err(`${llm}/chat0001/v1/messages`, { authorization: 'Bearer sk-ant-oat01-xyz' }, 401, /ключ Anthropic/);
    await err(`${llm}/gone0000/v1/messages`, { 'x-api-key': 'k' }, 404, /провайдера нет/);
    await err(`${llm}/noft0001/v1/messages`, { 'x-api-key': 'k' }, 400, /формат не определён/);
    expect(fake.seen).toHaveLength(0);
    const head = await new Promise<number>((resolve) => http.request(`${llm}/chat0001/api/hello`, { method: 'HEAD' }, (res) => resolve(res.statusCode ?? 0)).end());
    expect(head).toBe(200);
    const count = await post(`${llm}/chat0001/v1/messages/count_tokens`, { model: 'fake-model', messages: [{ role: 'user', content: 'x'.repeat(400) }] });
    expect((count.json!.input_tokens as number) > 100).toBe(true);
    // a picture counts as a picture, not as its base64
    const pic = await post(`${llm}/chat0001/v1/messages/count_tokens`, { model: 'fake-model', messages: [{ role: 'user', content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'A'.repeat(400_000) } }] }] });
    expect(pic.json!.input_tokens as number).toBeLessThan(2000);
  });

  it('a session on a provider of the OpenAI format: the translator of this server is its address, the key by the command', () => {
    const l = srv.app.providers.launchFor({ provider: 'chat0001', model: 'fake-model', name: 'Фейк', level: 'off' }, 'sess-9');
    if (!l || 'problem' in l) throw new Error(l?.problem ?? 'no launch');
    expect(l.env.ANTHROPIC_BASE_URL).toBe(`http://127.0.0.1:${srv.port}/llm/chat0001`);
    expect(l.keyHelper).toBe('qed-test-key chat0001');
    // the level reaches the translator as Anthropic's fields; the person's fields and the stickiness are its own
    expect(l.env.CLAUDE_CODE_EXTRA_BODY).toBe(JSON.stringify({ thinking: { type: 'disabled' } }));
    expect(l.env.ANTHROPIC_CUSTOM_HEADERS).toBeUndefined();
    expect(l.env.NO_PROXY).toMatch(/127\.0\.0\.1/);
    expect(Object.values(l.env).join('\n')).not.toMatch(/sk-provider/);
  });

});
