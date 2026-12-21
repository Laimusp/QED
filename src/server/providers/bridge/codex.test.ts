/**
 * T-231: the relay of sessions on Codex in the running server — `POST /llm/<provider>/codex/responses` through http.ts
 * to a fake service of the Responses format on 127.0.0.1 (no network, no Codex): the stream back byte for byte, the
 * key passed on, the model's level and suppliers and the provider's fields added, a refused field left out and
 * learned, the service's refusals in OpenAI's shape without the key, and what is refused before any request goes.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { Provider, ProviderModel } from '../../../shared/api.js';
import { CodexModelsService } from '../../codex/models.js';
import { startServer, type RunningServer } from '../../serve.js';
import { fileKeyStore } from '../keys.js';
import { ProvidersService } from '../service.js';
import { writeProviders } from '../store.js';
import type { Json } from './anthropic.js';
import { adjustWebSearchUsage, CodexSseFilter, refusedCodexField, requestContentBytes, withModelLevel } from './codex.js';

interface Seen {
  path: string;
  body: Json;
  headers: http.IncomingHttpHeaders;
}

interface Fake {
  base: string;
  seen: Seen[];
  reply: (r: Seen, res: http.ServerResponse) => void;
  close(): Promise<void>;
}

async function fakeService(): Promise<Fake> {
  const fake: Fake = { base: '', seen: [], reply: () => undefined, close: async () => undefined };
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const r = { path: req.url ?? '', body: JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') as Json, headers: req.headers };
      fake.seen.push(r);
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

const model: ProviderModel = {
  id: 'fake/model',
  name: 'Fake Model',
  context: 128_000,
  output: 8_000,
  price: { input: 1, output: 2, cache_read: null, cache_write: null },
  levels: ['off', 'low', 'medium', 'high'],
  default_level: 'medium',
  sources: {},
  edited: [],
  route: { order: ['wafer/us'], fallbacks: false },
};

const provider = (over: Partial<Provider>): Provider => ({
  id: 'resp0001',
  name: 'Фейк Responses',
  base_url: '',
  service: null,
  format: 'openai-responses',
  key_hint: 'sk-…test',
  currency: 'USD',
  proxy: false,
  sticky: true,
  strict: false,
  body: { provider: { ignore: ['bad'] }, plugins: [] },
  headers: { 'x-team': 'qed' },
  models: [model],
  missing: [],
  notes: [],
  checked_at: null,
  ...over,
});

/** Codex 0.170's request, in short (as captured live 18.11). */
const ask = (over: Json = {}): Json => ({
  model: 'fake/model',
  stream: true,
  input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'ping' }] }],
  tools: [{ type: 'function', name: 'exec_command', parameters: { type: 'object' } }, { type: 'web_search' }],
  tool_choice: 'auto',
  parallel_tool_calls: true,
  reasoning: { effort: 'xhigh', summary: 'auto' },
  store: false,
  include: ['reasoning.encrypted_content'],
  prompt_cache_key: 'thr-1',
  client_metadata: { session_id: 'thr-1' },
  ...over,
});

const SSE = 'event: response.created\ndata: {"type":"response.created","response":{"id":"r1"}}\n\nevent: response.completed\ndata: {"type":"response.completed","response":{"id":"r1","status":"completed","output":[]}}\n\n';

function post(url: string, body: Json, headers: Record<string, string> = { authorization: 'Bearer sk-provider-key' }): Promise<{ status: number; headers: http.IncomingHttpHeaders; text: string }> {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const payload = Buffer.from(JSON.stringify(body));
    const req = http.request({ method: 'POST', hostname: u.hostname, port: u.port, path: u.pathname, headers: { 'content-type': 'application/json', 'content-length': payload.length, 'session-id': 'thr-1', ...headers } }, (res) => {
      res.setEncoding('utf8');
      let text = '';
      res.on('data', (c: string) => (text += c));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, text }));
      res.on('error', reject);
    });
    req.on('error', reject);
    req.end(payload);
  });
}

function get(url: string): Promise<number> {
  return new Promise((resolve, reject) => {
    http
      .get(url, (res) => {
        res.resume();
        res.on('end', () => resolve(res.statusCode ?? 0));
      })
      .on('error', reject);
  });
}

describe('the relay of sessions on Codex (T-231)', () => {
  let home: string;
  let srv: RunningServer;
  let fake: Fake;
  const logs: string[] = [];
  let llm: string;

  beforeAll(async () => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-codex-relay-'));
    const settings = path.join(home, 'settings.json');
    fake = await fakeService();
    writeProviders(settings, [
      provider({ base_url: fake.base }),
      provider({ id: 'anth0001', name: 'Только Anthropic', format: 'anthropic', base_url: 'https://x.example' }),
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
      codexModels: new CodexModelsService({ read: async () => ({ models: [{ value: 'gpt-own', name: 'GPT Own', description: '', efforts: ['low', 'high'], default_effort: 'low', is_default: true }] }) }),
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

  it('the request goes on in Responses with the key, the suppliers, the provider’s fields, the thread as the session and the level kept to the model; the stream comes back as it is', async () => {
    fake.reply = (_r, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end(SSE);
    };
    const a = await post(`${llm}/resp0001/codex/responses`, ask());
    expect(a.status).toBe(200);
    expect(a.headers['content-type']).toBe('text/event-stream');
    expect(a.text).toBe(SSE);
    const up = fake.seen[0];
    expect(up.path).toBe('/v1/responses');
    expect(up.headers.authorization).toBe('Bearer sk-provider-key');
    expect(up.headers['x-team']).toBe('qed');
    // no known service: «держать у одного поставщика» goes as the header
    expect(up.headers['x-session-id']).toBe('thr-1');
    expect(up.body).toMatchObject({
      model: 'fake/model',
      stream: true,
      store: false,
      include: ['reasoning.encrypted_content'],
      // xhigh is not the model's: its deepest below it
      reasoning: { effort: 'high', summary: 'auto' },
      provider: { ignore: ['bad'], order: ['wafer/us'], allow_fallbacks: false },
      plugins: [],
      tools: [{ type: 'function', name: 'exec_command' }, { type: 'web_search' }],
    });
  });

  it('a field the service refuses is left out and the request sent again; the next request goes without it at once', async () => {
    let n = 0;
    fake.reply = (r, res) => {
      n++;
      if ('client_metadata' in r.body) {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: "Unsupported parameter: 'client_metadata'" } }));
        return;
      }
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end(SSE);
    };
    expect((await post(`${llm}/resp0001/codex/responses`, ask())).status).toBe(200);
    expect(n).toBe(2);
    expect((await post(`${llm}/resp0001/codex/responses`, ask())).status).toBe(200);
    expect(n).toBe(3);
    expect(logs.some((l) => /не принимает поле «client_metadata»/.test(l))).toBe(true);
  });

  it('a refusal of the service goes back with its status in OpenAI’s shape, the key cut out', async () => {
    fake.reply = (_r, res) => {
      res.writeHead(429, { 'content-type': 'application/json', 'retry-after': '7' });
      res.end(JSON.stringify({ error: { message: 'rate limited for key sk-provider-key' } }));
    };
    const a = await post(`${llm}/resp0001/codex/responses`, ask());
    expect(a.status).toBe(429);
    expect(a.headers['retry-after']).toBe('7');
    const e = JSON.parse(a.text) as { error: { message: string; type: string } };
    expect(e.error.type).toBe('rate_limit_error');
    expect(e.error.message).toContain('Фейк Responses');
    expect(e.error.message).not.toContain('sk-provider-key');
    expect(logs.join('\n')).not.toContain('sk-provider-key');
  });

  it('refused before any request: no key, a key of Anthropic, a page of a site, a provider without the format, the catalog of models', async () => {
    expect((await post(`${llm}/resp0001/codex/responses`, ask(), {})).status).toBe(401);
    expect((await post(`${llm}/resp0001/codex/responses`, ask(), { authorization: 'Bearer sk-ant-oat01-x' })).status).toBe(401);
    expect((await post(`${llm}/resp0001/codex/responses`, ask(), { authorization: 'Bearer k', origin: 'https://evil.example' })).status).toBe(403);
    const anth = await post(`${llm}/anth0001/codex/responses`, ask());
    expect(anth.status).toBe(400);
    expect(anth.text).toMatch(/Responses/);
    expect((await post(`${llm}/none0001/codex/responses`, ask())).status).toBe(404);
    expect(await get(`${llm}/resp0001/codex/models?client_version=0.170.0`)).toBe(404);
    expect(fake.seen).toHaveLength(0);
  });
});

describe('the models of QED providers for Codex in the server (T-231)', () => {
  let home: string;
  let srv: RunningServer;
  const api = async (method: string, p: string, body?: unknown): Promise<{ status: number; json: Json }> => {
    const r = await fetch(`${srv.url}${p}`, { method, headers: body ? { 'content-type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined });
    return { status: r.status, json: (await r.json()) as Json };
  };

  beforeAll(async () => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-codex-models-'));
    const settings = path.join(home, 'settings.json');
    writeProviders(settings, [provider({ base_url: 'http://127.0.0.1:9/v1' }), provider({ id: 'anth0001', name: 'Только Anthropic', format: 'anthropic', base_url: 'https://x.example' })]);
    srv = await startServer({
      root: null,
      port: 0,
      staticDir: null,
      recentFile: path.join(home, 'recent.json'),
      settingsFile: settings,
      log: () => undefined,
      watch: false,
      providers: new ProvidersService({ settingsFile: settings, log: () => undefined, keys: fileKeyStore(path.join(home, 'keys.json')), modelsDev: async () => null, keyCommand: (id) => `qed-test-key ${id}` }),
      codexModels: new CodexModelsService({ read: async () => ({ models: [{ value: 'gpt-own', name: 'GPT Own', description: '', efforts: ['low', 'high'], default_effort: 'low', is_default: true }] }) }),
    });
  });
  afterAll(async () => {
    await srv.close();
    fs.rmSync(home, { recursive: true, force: true });
  });

  it('the list: Codex’s own, then the models of the providers Codex can reach (one without the format — not)', async () => {
    const r = await api('GET', '/api/codex/models');
    expect(r.status).toBe(200);
    expect(r.json.models).toEqual([
      { value: 'gpt-own', name: 'GPT Own', description: '', efforts: ['low', 'high'], default_effort: 'low', is_default: true },
      { value: 'fake/model', name: 'Fake Model', description: '', efforts: ['none', 'low', 'medium', 'high'], default_effort: 'medium', is_default: false, provider: 'resp0001', provider_name: 'Фейк Responses' },
    ]);
  });

  it('the settings: a provider’s model with its provider, Codex’s own without, one Codex cannot reach refused', async () => {
    const ok = await api('PATCH', '/api/settings', { codex_model: 'fake/model', codex_provider: 'resp0001' });
    expect(ok.status).toBe(200);
    expect(ok.json.settings).toMatchObject({ codex_model: 'fake/model', codex_provider: 'resp0001' });
    const own = await api('PATCH', '/api/settings', { codex_model: 'gpt-own' });
    expect(own.json.settings).toMatchObject({ codex_model: 'gpt-own', codex_provider: null });
    const bad = await api('PATCH', '/api/settings', { codex_model: 'fake/model', codex_provider: 'anth0001' });
    expect(bad.status).toBe(400);
    expect(String(bad.json.error)).toMatch(/Responses/);
    const missing = await api('PATCH', '/api/settings', { codex_model: 'nope', codex_provider: 'resp0001' });
    expect(String(missing.json.error)).toMatch(/нет у провайдера/);
  });
});

describe('the level and the refused fields of the relay (T-231)', () => {
  it('the level Codex asks kept to the model’s; none asked — the model’s default; none fits — no effort', () => {
    const m = { levels: ['off', 'low', 'high'] as ProviderModel['levels'], default_level: 'low' as const };
    expect(withModelLevel({ reasoning: { effort: 'medium', summary: 'auto' } }, m)).toEqual({ reasoning: { effort: 'low', summary: 'auto' } });
    expect(withModelLevel({ reasoning: { effort: 'none' } }, m)).toEqual({ reasoning: { effort: 'none' } });
    expect(withModelLevel({ reasoning: { summary: 'auto' } }, m)).toEqual({ reasoning: { summary: 'auto', effort: 'low' } });
    expect(withModelLevel({ reasoning: { effort: 'ultra' } }, { levels: ['max'], default_level: 'max' })).toEqual({ reasoning: { effort: 'max' } });
    // the model has no levels: the effort goes, the summary stays
    expect(withModelLevel({ reasoning: { effort: 'high', summary: 'auto' } }, { levels: [], default_level: null })).toEqual({ reasoning: { summary: 'auto' } });
    expect(withModelLevel({ reasoning: { effort: 'high' } }, { levels: [], default_level: null })).toEqual({});
    // not in the settings: as asked
    expect(withModelLevel({ reasoning: { effort: 'xhigh' } }, null)).toEqual({ reasoning: { effort: 'xhigh' } });
    expect(withModelLevel({ input: [] }, null)).toEqual({ input: [] });
  });

  it('the field a refusal names, once; words common in refusals and the fields Codex needs are never taken', () => {
    const body = { model: 'm', input: [], store: false, include: ['reasoning.encrypted_content'], reasoning: { effort: 'high' }, prompt_cache_key: 'k' };
    expect(refusedCodexField('Unsupported parameter: reasoning.encrypted_content', body, new Set())).toBe('include');
    expect(refusedCodexField("unknown field `prompt_cache_key`", body, new Set())).toBe('prompt_cache_key');
    expect(refusedCodexField('invalid value for reasoning.effort', body, new Set())).toBe('reasoning');
    expect(refusedCodexField('invalid value for reasoning.effort', body, new Set(['reasoning']))).toBeNull();
    expect(refusedCodexField('store is not supported', body, new Set())).toBeNull();
    expect(refusedCodexField('model not found', body, new Set())).toBeNull();
  });
});

describe('web_search_call usage.input_tokens spike guard in Codex relay (T-323)', () => {
  it('adjustWebSearchUsage normalizes multi-step web_search_call jumps (real Ollama Cloud logs: 187K->339K, 90K->186K, Turn-1 617K)', () => {
    // 1. 187K -> 339K spike after one web_search_call
    const u1: Json = {
      input_tokens: 339_121,
      input_tokens_details: { cached_tokens: 191_360 },
      output_tokens: 1_941,
      total_tokens: 341_062,
    };
    const fix1 = adjustWebSearchUsage(u1, 760_000, { reqBytes: 750_000, inputTokens: 187_321 });
    expect(fix1).toEqual({ rawInput: 339_121, fixedInput: 189_819 });
    expect(u1.input_tokens).toBe(189_819);
    expect((u1.input_tokens_details as Json).cached_tokens).toBeLessThanOrEqual(189_819);
    expect(u1.total_tokens).toBe(189_819 + 1_941);

    // 2. 90K -> 186K spike after one web_search_call
    const u2: Json = {
      input_tokens: 185_985,
      input_tokens_details: { cached_tokens: 180_992 },
      output_tokens: 600,
      total_tokens: 186_585,
    };
    const fix2 = adjustWebSearchUsage(u2, 366_000, { reqBytes: 360_000, inputTokens: 90_361 });
    expect(fix2).toEqual({ rawInput: 185_985, fixedInput: 91_867 });
    expect(u2.input_tokens).toBe(91_867);
    expect((u2.input_tokens_details as Json).cached_tokens).toBeLessThanOrEqual(91_867);
    expect(u2.total_tokens).toBe(91_867 + 600);

    // 3. Turn 1 (no prior baseline) with 7 web_search_calls jumping ~70K -> 617K
    const u3: Json = {
      input_tokens: 617_046,
      input_tokens_details: { cached_tokens: 227_200 },
      output_tokens: 6_156,
      total_tokens: 623_202,
    };
    const fix3 = adjustWebSearchUsage(u3, 245_000, null);
    expect(fix3).toEqual({ rawInput: 617_046, fixedInput: 70_000 });
    expect(u3.input_tokens).toBe(70_000);
    expect((u3.input_tokens_details as Json).cached_tokens).toBeLessThanOrEqual(70_000);
    expect(u3.total_tokens).toBe(76_156);

    // 4. Normal non-summing provider with web_search_call stays untouched
    const u4: Json = { input_tokens: 95_000, output_tokens: 500, total_tokens: 95_500 };
    expect(adjustWebSearchUsage(u4, 366_000, { reqBytes: 360_000, inputTokens: 90_361 })).toBeNull();
    expect(u4.input_tokens).toBe(95_000);

    // 5. Base64 image blobs do not distort requestContentBytes
    const small = requestContentBytes({ input: [{ type: 'input_text', text: 'hello' }] });
    const withImg = requestContentBytes({
      input: [
        { type: 'input_text', text: 'hello' },
        { type: 'input_image', image_url: `data:image/png;base64,${'A'.repeat(200_000)}` },
      ],
    });
    expect(withImg - small).toBeLessThan(200);
  });

  it('CodexSseFilter streams normal events verbatim across arbitrary UTF-8 and CRLF chunks, and rewrites only spiked web_search_call usage', () => {
    // Normal stream without web_search_call: even a large usage jump passes through byte-for-byte
    const normalStream = [
      'event: response.output_text.delta\r\ndata: {"type":"response.output_text.delta","delta":"Привет мир 🚀"}\r\n\r\n',
      'event: response.completed\r\ndata: {"type":"response.completed","response":{"id":"r1","status":"completed","output":[],"usage":{"input_tokens":500000,"output_tokens":20,"total_tokens":500020}}}\r\n\r\n',
    ].join('');
    let cleanRecorded = 0;
    const f1 = new CodexSseFilter({ reqBytes: 40_000, prev: { reqBytes: 40_000, inputTokens: 10_000 }, bytesPerToken: 3.5, onCleanUsage: (n) => (cleanRecorded = n) });
    const rawBuf = Buffer.from(normalStream, 'utf8');
    let out1 = '';
    for (let i = 0; i < rawBuf.length; i += 3) out1 += f1.push(rawBuf.subarray(i, i + 3));
    out1 += f1.end();
    expect(out1).toBe(normalStream);
    expect(cleanRecorded).toBe(500_000);

    // Stream WITH web_search_call (no `event:` lines, split across tiny chunks) rewrites spiked usage
    const searchStream = [
      'data: {"type":"response.output_item.done","item":{"id":"ws_1","type":"web_search_call","status":"completed"}}\n\n',
      'data: {"type":"response.output_text.delta","delta":"Ответ по поиску"}\n\n',
      'data: {"type":"response.completed","response":{"id":"r2","status":"completed","output":[{"id":"ws_1","type":"web_search_call","status":"completed"}],"usage":{"input_tokens":185985,"input_tokens_details":{"cached_tokens":180992},"output_tokens":600,"total_tokens":186585}}}\n\n',
    ].join('');
    const fixes: Array<{ rawInput: number; fixedInput: number }> = [];
    const f2 = new CodexSseFilter({
      reqBytes: 366_000,
      prev: { reqBytes: 360_000, inputTokens: 90_361 },
      bytesPerToken: 3.5,
      onFixed: (fx) => fixes.push(fx),
    });
    const buf2 = Buffer.from(searchStream, 'utf8');
    let out2 = '';
    for (let i = 0; i < buf2.length; i += 7) out2 += f2.push(buf2.subarray(i, i + 7));
    out2 += f2.end();
    expect(fixes).toEqual([{ rawInput: 185_985, fixedInput: 91_867 }]);
    expect(out2).toContain('"delta":"Ответ по поиску"');
    const lastLine = out2.trim().split('\n').at(-1)!;
    const completed = JSON.parse(lastLine.replace(/^data:\s*/, '')) as { response: { usage: { input_tokens: number; input_tokens_details: { cached_tokens: number }; total_tokens: number } } };
    expect(completed.response.usage.input_tokens).toBe(91_867);
    expect(completed.response.usage.input_tokens_details.cached_tokens).toBeLessThanOrEqual(91_867);
    expect(completed.response.usage.total_tokens).toBe(91_867 + 600);
  });

  it('end-to-end through CodexRelay HTTP server: protects session across clean turn -> web_search_call spike -> back-to-back search -> clean turn, plus Turn-1 spike', async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-codex-ws-usage-'));
    const settings = path.join(home, 'settings.json');
    const fake = await fakeService();
    const logs: string[] = [];
    writeProviders(settings, [provider({ base_url: fake.base })]);
    const srv = await startServer({
      root: null,
      port: 0,
      staticDir: null,
      recentFile: path.join(home, 'recent.json'),
      settingsFile: settings,
      log: (l) => void logs.push(l),
      watch: false,
      providers: new ProvidersService({ settingsFile: settings, log: (l) => void logs.push(l), keys: fileKeyStore(path.join(home, 'keys.json')), modelsDev: async () => null, keyCommand: (id) => `qed-test-key ${id}` }),
      codexModels: new CodexModelsService({ read: async () => ({ models: [] }) }),
    });
    const url = `${srv.url}/llm/resp0001/codex/responses`;
    const parseCompletedUsage = (sse: string) => {
      const dataLine = sse
        .split(/\r?\n/)
        .filter((l) => l.startsWith('data: '))
        .at(-1)!;
      return (JSON.parse(dataLine.slice(6)) as { response: { usage: { input_tokens: number; input_tokens_details?: { cached_tokens?: number }; output_tokens: number; total_tokens: number } } }).response.usage;
    };
    const mkSse = (usage: Json, withSearch: boolean) =>
      [
        'event: response.created\ndata: {"type":"response.created","response":{"id":"r"}}\n\n',
        ...(withSearch ? ['event: response.output_item.done\ndata: {"type":"response.output_item.done","item":{"id":"ws_1","type":"web_search_call","status":"completed"}}\n\n'] : []),
        `event: response.completed\ndata: ${JSON.stringify({ type: 'response.completed', response: { id: 'r', status: 'completed', output: withSearch ? [{ id: 'ws_1', type: 'web_search_call', status: 'completed' }] : [], usage } })}\n\n`,
      ].join('');

    try {
      // Turn 1 (clean): establishes session baseline (90 361 tokens)
      fake.reply = (_r, res) => {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.end(mkSse({ input_tokens: 90_361, input_tokens_details: { cached_tokens: 87_936 }, output_tokens: 406, total_tokens: 90_767 }, false));
      };
      const t1 = await post(url, ask({ prompt_cache_key: 'thr-ws' }), { authorization: 'Bearer sk-provider-key', 'session-id': 'thr-ws' });
      expect(parseCompletedUsage(t1.text).input_tokens).toBe(90_361);

      // Turn 2 (web_search_call spike 90K -> 186K): clamped back to ~90K
      fake.reply = (_r, res) => {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.end(mkSse({ input_tokens: 185_985, input_tokens_details: { cached_tokens: 180_992 }, output_tokens: 600, total_tokens: 186_585 }, true));
      };
      const t2 = await post(url, ask({ prompt_cache_key: 'thr-ws' }), { authorization: 'Bearer sk-provider-key', 'session-id': 'thr-ws' });
      const u2 = parseCompletedUsage(t2.text);
      expect(u2.input_tokens).toBe(90_361);
      expect(u2.input_tokens_details?.cached_tokens).toBeLessThanOrEqual(u2.input_tokens);
      expect(u2.total_tokens).toBe(90_361 + 600);
      expect(logs.some((l) => /web_search_call завысил input_tokens \(185985 → 90361\)/.test(l))).toBe(true);

      // Turn 3 (back-to-back web_search_call spike): still anchored to Turn 1 clean baseline
      fake.reply = (_r, res) => {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.end(mkSse({ input_tokens: 339_121, input_tokens_details: { cached_tokens: 191_360 }, output_tokens: 1_941, total_tokens: 341_062 }, true));
      };
      const t3 = await post(url, ask({ prompt_cache_key: 'thr-ws' }), { authorization: 'Bearer sk-provider-key', 'session-id': 'thr-ws' });
      expect(parseCompletedUsage(t3.text).input_tokens).toBe(90_361);

      // Turn 4 (clean, no web_search_call): passes through verbatim
      const cleanSse = mkSse({ input_tokens: 91_979, input_tokens_details: { cached_tokens: 90_880 }, output_tokens: 566, total_tokens: 92_545 }, false);
      fake.reply = (_r, res) => {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.end(cleanSse);
      };
      const t4 = await post(url, ask({ prompt_cache_key: 'thr-ws' }), { authorization: 'Bearer sk-provider-key', 'session-id': 'thr-ws' });
      expect(t4.text).toBe(cleanSse);

      // Brand-new session Turn-1 web_search_call spike (617K on a tiny request): caught via byte estimate
      fake.reply = (_r, res) => {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.end(mkSse({ input_tokens: 617_046, input_tokens_details: { cached_tokens: 227_200 }, output_tokens: 6_156, total_tokens: 623_202 }, true));
      };
      const tNew = await post(url, ask({ prompt_cache_key: 'thr-brand-new' }), { authorization: 'Bearer sk-provider-key', 'session-id': 'thr-brand-new' });
      const uNew = parseCompletedUsage(tNew.text);
      expect(uNew.input_tokens).toBeLessThan(10_000);
      expect(uNew.total_tokens).toBe(uNew.input_tokens + 6_156);
    } finally {
      await srv.close();
      await fake.close();
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
});
