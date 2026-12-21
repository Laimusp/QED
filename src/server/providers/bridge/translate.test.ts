/**
 * T-139: the translator's two directions without a network — Claude Code's request (the shape of 2.1.317: the billing
 * line, `system` messages between turns, `cache_control` on a call, thinking blocks with the carry) → Chat Completions
 * and Responses, and their streams → Anthropic's events.
 */
import { describe, expect, it } from 'vitest';
import {
  AnthropicStream,
  CARRY_PREFIX,
  decodeCarry,
  effortFor,
  encodeCarry,
  MessageCollector,
  readRequest,
  type ARequest,
  type Json,
} from './anthropic.js';
import { callArgs, chatBody, chatMessages, ChatTranslator, GEMINI_SKIP_SIGNATURE, shortId, StreamFailure, type ChatDialect } from './chat.js';
import { responsesBody, responsesInput, ResponsesTranslator } from './responses.js';
import { geminiSchema, plainSchema } from './schema.js';
import { refusedField } from './server.js';
import { SseReader } from './sse.js';

const OPENAI: ChatDialect = { gemini: false, maxField: 'max_tokens', shortIds: false };

/** Claude Code's schema of Read (2.1.317) */
const READ_SCHEMA = {
  $schema: 'https://json-schema.org/draft/2020-12/schema',
  type: 'object',
  properties: {
    file_path: { description: 'The absolute path', type: 'string' },
    offset: { type: 'integer', minimum: 0, maximum: 9007199254740991 },
    limit: { type: 'integer', exclusiveMinimum: 0, maximum: 9007199254740991 },
  },
  required: ['file_path'],
  additionalProperties: false,
};

function request(over: Json = {}): Json {
  return {
    model: 'm-1',
    max_tokens: 32000,
    stream: true,
    thinking: { type: 'adaptive', display: 'omitted' },
    context_management: { edits: [{ type: 'clear_thinking_20251015', keep: 'all' }] },
    output_config: { effort: 'xhigh' },
    metadata: { user_id: JSON.stringify({ device_id: 'd', account_uuid: '', session_id: 'sess-42' }) },
    system: [
      { type: 'text', text: 'x-anthropic-billing-header: cc_version=2.1.317; cc_entrypoint=sdk-cli;' },
      { type: 'text', text: 'You are a Claude agent.', cache_control: { type: 'ephemeral' } },
      { type: 'text', text: 'Main prompt.', cache_control: { type: 'ephemeral' } },
    ],
    tools: [
      { name: 'Read', description: 'Reads a file', input_schema: READ_SCHEMA },
      { type: 'web_search_20250305', name: 'web_search', max_uses: 5 },
    ],
    messages: [
      { role: 'user', content: [{ type: 'text', text: 'read a.txt' }] },
      { role: 'system', content: '# Environment' },
      {
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: 'I will read it.', signature: encodeCarry({ rf: 'reasoning_content' }) },
          { type: 'thinking', thinking: '', signature: encodeCarry({ ts: { call_1: 'SIG-1' } }) },
          { type: 'tool_use', id: 'call_1', name: 'Read', input: { file_path: 'a.txt' }, cache_control: { type: 'ephemeral' } },
        ],
      },
      {
        role: 'user',
        content: [
          { type: 'tool_result', tool_use_id: 'call_1', content: [{ type: 'text', text: 'hello' }, { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'iVBOR' } }], is_error: false },
        ],
      },
      { role: 'system', content: [{ type: 'text', text: 'Reminder.', cache_control: { type: 'ephemeral' } }] },
    ],
    ...over,
  };
}

const read = (over: Json = {}): ARequest => {
  const r = readRequest(request(over));
  if (typeof r === 'string') throw new Error(r);
  return r;
};

/** Anthropic's events of a translator run, folded into a message. */
function run(feed: (t: { out: AnthropicStream }) => void): { events: string[]; message: Json } {
  const c = new MessageCollector();
  const events: string[] = [];
  const out = new AnthropicStream((type, data) => {
    events.push(type);
    c.emit(type, data);
  }, 'm-1');
  feed({ out });
  return { events, message: c.result() };
}

describe('the server-sent events reader', () => {
  it('lines split anywhere, \\r\\n halves across chunks, comments, data of two lines, the last event without its blank line', () => {
    const got: Array<[string | null, string]> = [];
    const r = new SseReader((e) => got.push([e.event, e.data]));
    for (const piece of [': ping\r', '\nevent: a\r', '\ndata: {"x":', '1}\r\n\r\ndata: one\ndata: two\n\n', 'data: [DONE]']) r.push(piece);
    r.end();
    expect(got).toEqual([
      ['a', '{"x":1}'],
      [null, 'one\ntwo'],
      [null, '[DONE]'],
    ]);
  });
});

describe('Claude Code’s request read', () => {
  it('the billing line dropped, server tools skipped, the level and the conversation found', () => {
    const r = read();
    expect(r.system).toBe('You are a Claude agent.\n\nMain prompt.');
    expect(r.tools.map((t) => t.name)).toEqual(['Read']);
    expect(r.level).toBe('xhigh');
    expect(r.session).toBe('sess-42');
    expect(r.stream).toBe(true);
    expect(read({ thinking: { type: 'disabled' } }).level).toBe('off');
    expect(read({ output_config: undefined }).level).toBeNull();
    expect(readRequest({ model: 'x' })).toMatch(/нет сообщений/);
    expect(readRequest({ model: 'x', messages: [{ role: 'tool', content: 'x' }] })).toMatch(/без роли/);
  });

  it('the level kept to the model’s own: the deepest not deeper, else the shallowest; off it lacks — nothing', () => {
    expect(effortFor('xhigh', ['low', 'medium', 'high'])).toBe('high');
    expect(effortFor('minimal', ['off', 'low', 'high'])).toBe('low');
    expect(effortFor('off', ['off', 'low'])).toBe('none');
    expect(effortFor('off', ['low', 'high'])).toBeNull();
    expect(effortFor('high', [])).toBeNull();
    expect(effortFor('max', null)).toBe('max');
    expect(effortFor(null, ['low'])).toBeNull();
  });

  it('the carry: ours read back, an Anthropic signature or noise is not', () => {
    const sig = encodeCarry({ rf: 'reasoning', ts: { a: 'b' } });
    expect(sig.startsWith(CARRY_PREFIX)).toBe(true);
    expect(decodeCarry(sig)).toEqual({ rf: 'reasoning', ts: { a: 'b' } });
    expect(decodeCarry('EqQBCkgIBxABGAIqQKz')).toBeNull();
    expect(decodeCarry(`${CARRY_PREFIX}@@@`)).toBeNull();
    expect(decodeCarry(undefined)).toBeNull();
  });
});

describe('Anthropic → Chat Completions', () => {
  it('system first, reminders into the user’s text, the call with its reasoning, the result as a tool message, its picture after', () => {
    const msgs = chatMessages(read(), OPENAI);
    expect(msgs.map((m) => m.role)).toEqual(['system', 'user', 'assistant', 'tool', 'user']);
    expect(msgs[1].content).toBe('read a.txt\n\n# Environment');
    expect(msgs[2]).toEqual({
      role: 'assistant',
      content: null,
      tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'Read', arguments: '{"file_path":"a.txt"}' } }],
      reasoning_content: 'I will read it.',
    });
    expect(msgs[3]).toEqual({ role: 'tool', tool_call_id: 'call_1', content: 'hello' });
    expect(msgs[4].content).toEqual([
      { type: 'image_url', image_url: { url: 'data:image/png;base64,iVBOR' } },
      { type: 'text', text: 'Reminder.' },
    ]);
  });

  it('a PDF of the user and of a tool result (`Read` of a PDF) goes as a file, never as a picture', () => {
    const pdf = { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: 'JVBER' }, title: 'a.pdf' };
    const r = read({
      messages: [
        { role: 'user', content: [pdf, { type: 'text', text: 'read it' }] },
        { role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'Read', input: {} }] },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: [{ type: 'text', text: 'PDF:' }, pdf] }] },
      ],
    });
    const msgs = chatMessages(r, OPENAI);
    const file = { type: 'file', file: { filename: 'a.pdf', file_data: 'data:application/pdf;base64,JVBER' } };
    expect(msgs[1].content).toEqual([file, { type: 'text', text: 'read it' }]);
    expect(msgs[3]).toEqual({ role: 'tool', tool_call_id: 't1', content: 'PDF:' });
    expect(msgs[4].content).toEqual([file]);
    const items = responsesInput(r);
    expect(items[0]).toEqual({ role: 'user', content: [{ type: 'input_file', filename: 'a.pdf', file_data: 'data:application/pdf;base64,JVBER' }, { type: 'input_text', text: 'read it' }] });
    expect(items.at(-1)).toEqual({ role: 'user', content: [{ type: 'input_file', filename: 'a.pdf', file_data: 'data:application/pdf;base64,JVBER' }] });
  });

  it('a thinking block of another model (an Anthropic signature) is not sent; an empty assistant’s message is left out', () => {
    const r = read({
      messages: [
        { role: 'user', content: 'hi' },
        { role: 'assistant', content: [{ type: 'thinking', thinking: 'Claude thought', signature: 'EqQBCkgIBxAB' }, { type: 'text', text: 'Hello' }] },
        { role: 'assistant', content: [{ type: 'redacted_thinking', data: 'x' }] },
        { role: 'user', content: 'bye' },
      ],
    });
    expect(chatMessages(r, OPENAI)).toEqual([
      { role: 'system', content: 'You are a Claude agent.\n\nMain prompt.' },
      { role: 'user', content: 'hi' },
      { role: 'assistant', content: 'Hello' },
      { role: 'user', content: 'bye' },
    ]);
  });

  it('Gemini: its signature back on its call, the stand-in on a first call without one; the schema in its subset', () => {
    const g = { ...OPENAI, gemini: true };
    const msgs = chatMessages(read(), g);
    expect((msgs[2].tool_calls as Json[])[0].extra_content).toEqual({ google: { thought_signature: 'SIG-1' } });
    const other = read({ messages: [{ role: 'user', content: 'x' }, { role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'Read', input: {} }, { type: 'tool_use', id: 't2', name: 'Read', input: {} }] }] });
    const calls = chatMessages(other, g)[2].tool_calls as Json[];
    expect(calls[0].extra_content).toEqual({ google: { thought_signature: GEMINI_SKIP_SIGNATURE } });
    expect(calls[1].extra_content).toBeUndefined();
    const s = geminiSchema(READ_SCHEMA);
    expect(s).toEqual({
      type: 'object',
      properties: { file_path: { description: 'The absolute path', type: 'string' }, offset: { type: 'integer', minimum: 0, maximum: 9007199254740991 }, limit: { type: 'integer', minimum: 0, maximum: 9007199254740991 } },
      required: ['file_path'],
    });
    expect(geminiSchema({ allOf: [{ type: 'object', properties: { a: { const: 'x' } } }, { required: ['a', 'gone'] }], type: ['string', 'null'] })).toEqual({ type: 'string', nullable: true, properties: { a: { enum: ['x'] } }, required: ['a'] });
    expect(plainSchema(READ_SCHEMA).$schema).toBeUndefined();
    // local references inlined, a cycle cut
    const refs = { type: 'object', properties: { cfg: { $ref: '#/$defs/Config' }, tree: { $ref: '#/$defs/Node' } }, $defs: { Config: { type: 'object', properties: { name: { type: 'string' } }, required: ['name'] }, Node: { type: 'object', properties: { child: { $ref: '#/$defs/Node' } } } } };
    expect(geminiSchema(refs)).toEqual({
      type: 'object',
      properties: { cfg: { type: 'object', properties: { name: { type: 'string' } }, required: ['name'] }, tree: { type: 'object', properties: { child: { type: 'object' } } } },
    });
  });

  it('Mistral: ids of 9 letters and digits, the same on the call and its result; its own kept', () => {
    const m = chatMessages(read(), { ...OPENAI, shortIds: true });
    const id = (m[2].tool_calls as Json[])[0].id as string;
    expect(id).toMatch(/^[a-zA-Z0-9]{9}$/);
    expect(m[3].tool_call_id).toBe(id);
    expect(shortId('AbC123xyZ')).toBe('AbC123xyZ');
    expect(shortId('toolu_01ABC')).toBe(shortId('toolu_01ABC'));
  });

  it('the body: the stream with usage, the tools, the level, the length; what the service refused is left out', () => {
    const b = chatBody(read({ tool_choice: { type: 'any', disable_parallel_tool_use: true }, temperature: 0.3, stop_sequences: ['END'] }), { effort: 'high', dialect: OPENAI, drop: new Set() });
    expect(b).toMatchObject({ model: 'm-1', stream: true, stream_options: { include_usage: true }, max_tokens: 32000, tool_choice: 'required', parallel_tool_calls: false, temperature: 0.3, stop: ['END'], reasoning_effort: 'high' });
    expect((b.tools as Json[])[0]).toEqual({ type: 'function', function: { name: 'Read', description: 'Reads a file', parameters: plainSchema(READ_SCHEMA) } });
    const lean = chatBody(read({ temperature: 0.3 }), { effort: 'high', dialect: { ...OPENAI, maxField: 'max_completion_tokens' }, drop: new Set(['temperature', 'reasoning', 'stream_options']) });
    expect(lean.temperature).toBeUndefined();
    expect(lean.reasoning_effort).toBeUndefined();
    expect(lean.stream_options).toBeUndefined();
    expect(lean.max_completion_tokens).toBe(32000);
    expect(lean.max_tokens).toBeUndefined();
  });
});

describe('Chat Completions stream → Anthropic', () => {
  it('reasoning, text, a call in pieces with another interleaved: blocks in order, calls whole at the end, the usage without the cache in the input', () => {
    const { events, message } = run(({ out }) => {
      const t = new ChatTranslator(out);
      const ch = (delta: Json, extra: Json = {}) => t.chunk({ choices: [{ index: 0, delta, ...extra }] });
      ch({ role: 'assistant', reasoning_content: 'Think ' });
      ch({ reasoning_content: 'more.' });
      ch({ content: 'Reading.' });
      ch({ tool_calls: [{ index: 0, id: 'c1', type: 'function', function: { name: 'Read', arguments: '{"file_' } }] });
      ch({ tool_calls: [{ index: 1, id: 'c2', type: 'function', function: { name: 'Glob', arguments: '{"pattern":"*"}' } }] });
      ch({ tool_calls: [{ index: 0, function: { arguments: 'path":"a"}' } }] });
      ch({}, { finish_reason: 'tool_calls' });
      t.chunk({ choices: [], usage: { prompt_tokens: 1000, completion_tokens: 50, prompt_tokens_details: { cached_tokens: 800 } } });
      t.end();
    });
    expect(events[0]).toBe('message_start');
    expect(events.at(-1)).toBe('message_stop');
    const content = message.content as Json[];
    expect(content.map((b) => b.type)).toEqual(['thinking', 'text', 'tool_use', 'tool_use']);
    expect(content[0]).toMatchObject({ thinking: 'Think more.' });
    expect(decodeCarry(content[0].signature)).toEqual({ rf: 'reasoning_content' });
    expect(content[1]).toMatchObject({ text: 'Reading.' });
    expect(content[2]).toEqual({ type: 'tool_use', id: 'c1', name: 'Read', input: { file_path: 'a' } });
    expect(content[3]).toEqual({ type: 'tool_use', id: 'c2', name: 'Glob', input: { pattern: '*' } });
    expect(message.stop_reason).toBe('tool_use');
    expect(message.usage).toEqual({ input_tokens: 200, output_tokens: 50, cache_read_input_tokens: 800, cache_creation_input_tokens: 0 });
  });

  it('Gemini: calls without index, one id twice, the signature on the call → a carry block; a whole answer (no stream) reads the same', () => {
    const { message } = run(({ out }) => {
      const t = new ChatTranslator(out);
      t.chunk({
        choices: [
          {
            index: 0,
            message: {
              role: 'assistant',
              content: null,
              tool_calls: [
                { id: 'same', type: 'function', function: { name: 'Read', arguments: '{"file_path":"a"}' }, extra_content: { google: { thought_signature: 'G-SIG' } } },
                { id: 'same', type: 'function', function: { name: 'Read', arguments: '{"file_path":"b"}' } },
              ],
            },
            finish_reason: 'stop',
          },
        ],
        usage: { prompt_tokens: 10, completion_tokens: 5 },
      });
      t.end();
    });
    const content = message.content as Json[];
    expect(content.map((b) => b.type)).toEqual(['tool_use', 'tool_use', 'thinking']);
    expect(content[0].id).toBe('same');
    expect(content[1].id).not.toBe('same');
    expect(decodeCarry(content[2].signature)).toEqual({ ts: { same: 'G-SIG' } });
    expect(message.stop_reason).toBe('tool_use');
  });

  it('cut at the length: max_tokens even with a call; arguments that are not JSON are wrapped; an error chunk breaks off', () => {
    const { message } = run(({ out }) => {
      const t = new ChatTranslator(out);
      t.chunk({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'c', function: { name: 'Write', arguments: '{"content":"aaa' } }] }, finish_reason: 'length' }] });
      t.end();
    });
    expect(message.stop_reason).toBe('max_tokens');
    expect((message.content as Json[])[0].input).toEqual({ arguments: '{"content":"aaa' });
    expect(callArgs('')).toBe('{}');
    expect(callArgs('[1]')).toBe('{"arguments":"[1]"}');
    const t = new ChatTranslator(new AnthropicStream(() => undefined, 'm'));
    expect(() => t.chunk({ error: { message: 'Rate limit', code: 429 } })).toThrow(StreamFailure);
  });
});

describe('Anthropic → Responses', () => {
  it('the system prompt as instructions, reminders as system messages, the results as outputs, store off, encrypted reasoning asked', () => {
    const b = responsesBody(read(), { effort: 'high', drop: new Set() });
    expect(b).toMatchObject({ model: 'm-1', stream: true, store: false, include: ['reasoning.encrypted_content'], instructions: 'You are a Claude agent.\n\nMain prompt.', max_output_tokens: 32000, reasoning: { effort: 'high' } });
    expect((b.tools as Json[])[0]).toEqual({ type: 'function', name: 'Read', description: 'Reads a file', parameters: plainSchema(READ_SCHEMA), strict: false });
    const input = b.input as Json[];
    expect(input.map((i) => i.type ?? i.role)).toEqual(['user', 'system', 'function_call', 'function_call_output', 'user', 'system']);
    expect(input[3]).toEqual({ type: 'function_call_output', call_id: 'call_1', output: 'hello' });
    expect(input[4]).toEqual({ role: 'user', content: [{ type: 'input_image', image_url: 'data:image/png;base64,iVBOR' }] });
    expect(responsesBody(read(), { effort: null, drop: new Set(['include']) }).include).toBeUndefined();
  });

  it('a reasoning item before a text keeps its place: R1 → call → R2 → text, not R2 first', () => {
    const { message } = run(({ out }) => {
      const t = new ResponsesTranslator(out, 'p/m');
      t.event({ type: 'response.output_item.done', output_index: 0, item: { type: 'reasoning', id: 'r1', summary: [], encrypted_content: 'E1' } });
      t.event({ type: 'response.output_item.done', output_index: 1, item: { type: 'function_call', id: 'f1', call_id: 'c1', name: 'Read', arguments: '{}' } });
      t.event({ type: 'response.output_item.done', output_index: 2, item: { type: 'reasoning', id: 'r2', summary: [], encrypted_content: 'E2' } });
      t.event({ type: 'response.output_text.delta', item_id: 'm1', delta: 'Then this.' });
      t.event({ type: 'response.output_item.done', output_index: 3, item: { type: 'message', id: 'm1', content: [{ type: 'output_text', text: 'Then this.' }] } });
      t.event({ type: 'response.output_item.done', output_index: 4, item: { type: 'reasoning', id: 'r3', summary: [], encrypted_content: 'E3' } });
      t.event({ type: 'response.completed', response: { status: 'completed' } });
      t.end();
    });
    const content = message.content as Json[];
    // as Claude Code sends it back: the thinking first
    const back = read({ messages: [{ role: 'user', content: 'go' }, { role: 'assistant', content: [content.at(-1)!, ...content.slice(0, -1)] }] });
    const items = responsesInput(back, 'p/m');
    expect(items.map((i) => (i.type === 'reasoning' ? String(i.encrypted_content) : String(i.type ?? i.role)))).toEqual(['user', 'E1', 'function_call', 'E2', 'assistant', 'E3']);
    // another provider's or model's items stay home
    expect(responsesInput(back, 'q/m').some((i) => i.type === 'reasoning')).toBe(false);
  });

  it('reasoning items back each before its call, though Claude Code put the thinking first', () => {
    const ri = [
      { item: { type: 'reasoning', id: 'rs_1', summary: [], encrypted_content: 'E1' }, before: 'c1' },
      { item: { type: 'reasoning', id: 'rs_2', summary: [], encrypted_content: 'E2' }, before: 'c2' },
      { item: { type: 'reasoning', id: 'rs_0', summary: [], encrypted_content: 'E0' } },
    ];
    const r = read({
      messages: [
        { role: 'user', content: 'go' },
        {
          role: 'assistant',
          content: [
            { type: 'thinking', thinking: '', signature: encodeCarry({ ri }) },
            { type: 'text', text: 'Two steps.' },
            { type: 'tool_use', id: 'c1', name: 'Read', input: { file_path: 'a' } },
            { type: 'tool_use', id: 'c2', name: 'Read', input: { file_path: 'b' } },
          ],
        },
      ],
    });
    const items = responsesInput(r);
    expect(items.map((i) => (i.type === 'reasoning' ? `r:${String(i.encrypted_content)}` : String(i.type ?? i.role)))).toEqual(['user', 'r:E0', 'assistant', 'r:E1', 'function_call', 'r:E2', 'function_call']);
  });
});

describe('Responses stream → Anthropic', () => {
  it('a reasoning item without its encrypted content is nothing to send back: no carry', () => {
    const { message } = run(({ out }) => {
      const t = new ResponsesTranslator(out);
      t.event({ type: 'response.output_item.done', output_index: 0, item: { type: 'reasoning', id: 'rs_1', summary: [] } });
      t.event({ type: 'response.output_text.delta', item_id: 'm', delta: 'hi' });
      t.end();
    });
    expect(message.content).toEqual([{ type: 'text', text: 'hi' }]);
  });

  it('reasoning, a call in pieces, text: the call whole at its end, the reasoning items in one carry with their calls', () => {
    const { message } = run(({ out }) => {
      const t = new ResponsesTranslator(out);
      t.event({ type: 'response.created', response: { id: 'r' } });
      t.event({ type: 'response.output_item.added', output_index: 0, item: { type: 'reasoning', id: 'rs_1' } });
      t.event({ type: 'response.reasoning_text.delta', item_id: 'rs_1', delta: 'shown only' });
      t.event({ type: 'response.output_item.done', output_index: 0, item: { type: 'reasoning', id: 'rs_1', summary: [], encrypted_content: 'ENC', status: 'completed' } });
      t.event({ type: 'response.output_item.added', output_index: 1, item: { type: 'function_call', id: 'fc_1', call_id: 'call_9', name: 'Read', arguments: '' } });
      t.event({ type: 'response.function_call_arguments.delta', item_id: 'fc_1', output_index: 1, delta: '{"file_path":' });
      t.event({ type: 'response.function_call_arguments.delta', item_id: 'fc_1', output_index: 1, delta: '"a"}' });
      t.event({ type: 'response.output_item.done', output_index: 1, item: { type: 'function_call', id: 'fc_1', call_id: 'call_9', name: 'Read', status: 'completed' } });
      t.event({ type: 'response.completed', response: { status: 'completed', usage: { input_tokens: 500, output_tokens: 20, input_tokens_details: { cached_tokens: 400 } } } });
      t.end();
    });
    const content = message.content as Json[];
    expect(content.map((b) => b.type)).toEqual(['thinking', 'tool_use', 'thinking']);
    expect(decodeCarry(content[0].signature)).toEqual({});
    expect(content[1]).toEqual({ type: 'tool_use', id: 'call_9', name: 'Read', input: { file_path: 'a' } });
    expect(decodeCarry(content[2].signature)).toEqual({ ri: [{ item: { type: 'reasoning', summary: [], encrypted_content: 'ENC' }, before: 'call_9' }] });
    expect(message.stop_reason).toBe('tool_use');
    expect(message.usage).toEqual({ input_tokens: 100, output_tokens: 20, cache_read_input_tokens: 400, cache_creation_input_tokens: 0 });
  });

  it('the end of a call repeating its fields empty keeps what came in pieces; no id at all — one is made', () => {
    const { message } = run(({ out }) => {
      const t = new ResponsesTranslator(out);
      t.event({ type: 'response.output_item.added', output_index: 0, item: { type: 'function_call', id: 'fc_1', call_id: '', name: 'Read', arguments: '' } });
      t.event({ type: 'response.function_call_arguments.delta', item_id: 'fc_1', output_index: 0, delta: '{"file_path":"a"}' });
      t.event({ type: 'response.output_item.done', output_index: 0, item: { type: 'function_call', id: 'fc_1', call_id: '', name: 'Read', arguments: '' } });
      t.event({ type: 'response.completed', response: { status: 'completed' } });
      t.end();
    });
    expect((message.content as Json[])[0]).toEqual({ type: 'tool_use', id: 'fc_1', name: 'Read', input: { file_path: 'a' } });
  });

  it('a refusal of the model ends as a refusal in both formats', () => {
    const chat = run(({ out }) => {
      const t = new ChatTranslator(out);
      t.chunk({ choices: [{ index: 0, delta: { refusal: 'I can’t help with that.' }, finish_reason: 'stop' }] });
      t.end();
    }).message;
    expect(chat).toMatchObject({ content: [{ type: 'text', text: 'I can’t help with that.' }], stop_reason: 'refusal' });
    const resp = run(({ out }) => {
      const t = new ResponsesTranslator(out);
      t.event({ type: 'response.refusal.delta', item_id: 'm', delta: 'No.' });
      t.event({ type: 'response.completed', response: { status: 'completed' } });
      t.end();
    }).message;
    expect(resp).toMatchObject({ content: [{ type: 'text', text: 'No.' }], stop_reason: 'refusal' });
    const filtered = run(({ out }) => {
      const t = new ResponsesTranslator(out);
      t.whole({ status: 'incomplete', incomplete_details: { reason: 'content_filter' }, output: [] });
      t.end();
    }).message;
    expect(filtered.stop_reason).toBe('refusal');
  });

  it('a whole response, cut at the length → max_tokens; a failed one breaks off with its words', () => {
    const { message } = run(({ out }) => {
      const t = new ResponsesTranslator(out);
      t.whole({ status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' }, output: [{ type: 'message', id: 'm', content: [{ type: 'output_text', text: 'Partial' }] }], usage: { input_tokens: 5, output_tokens: 5 } });
      t.end();
    });
    expect(message.content).toEqual([{ type: 'text', text: 'Partial' }]);
    expect(message.stop_reason).toBe('max_tokens');
    const t = new ResponsesTranslator(new AnthropicStream(() => undefined, 'm'));
    expect(() => t.event({ type: 'response.failed', response: { error: { message: 'boom' } } })).toThrow('boom');
    expect(() => t.event({ type: 'error', code: 'rate_limit_exceeded', message: 'slow down' })).toThrow(expect.objectContaining({ status: 429 }));
    expect(() => t.whole({ status: 'failed', error: { code: 'context_length_exceeded', message: 'too long' }, output: [] })).toThrow(expect.objectContaining({ status: 400, message: 'too long' }));
  });
});

describe('what a refusal of the service names', () => {
  it('the field it does not take, once; the length field of OpenAI’s reasoning models; unknown words — none', () => {
    const none = new Set<never>();
    expect(refusedField("Unsupported parameter: 'temperature' is not supported with this model.", none, 'openai-chat', 'max_tokens')).toBe('temperature');
    expect(refusedField("Unsupported parameter: 'max_tokens' is not supported with this model. Use 'max_completion_tokens' instead.", none, 'openai-chat', 'max_tokens')).toBe('max_completion_tokens');
    expect(refusedField('Unrecognized request argument supplied: reasoning_effort', none, 'openai-chat', 'max_tokens')).toBe('reasoning');
    expect(refusedField('Extra inputs are not permitted: stream_options', none, 'openai-chat', 'max_tokens')).toBe('stream_options');
    expect(refusedField("Encrypted content is not supported for this model (include)", none, 'openai-responses', 'max_tokens')).toBe('include');
    // the value `reasoning.encrypted_content` names `include`, not the effort
    expect(refusedField("Invalid value: 'reasoning.encrypted_content'. Supported values are: 'file_search_call.results'.", none, 'openai-responses', 'max_tokens')).toBe('include');
    expect(refusedField("Unsupported parameter: 'temperature'", new Set(['temperature'] as const), 'openai-chat', 'max_tokens')).toBeNull();
    expect(refusedField('The reasoning_content field is not allowed in input messages (invalid)', none, 'openai-chat', 'max_tokens')).toBe('reasoning_back');
    expect(refusedField('Invalid API key', none, 'openai-chat', 'max_tokens')).toBeNull();
    expect(refusedField('messages: field required', none, 'openai-chat', 'max_tokens')).toBeNull();
  });
});
