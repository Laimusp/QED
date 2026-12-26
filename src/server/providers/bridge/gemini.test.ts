/**
 * T-303: Gemini Developer API ↔ Anthropic / OpenAI Chat / OpenAI Responses translation layer
 * (requests, thinking carry round-trip, tool calls & agy's role:'model' functionResponse quirk,
 * Anthropic SSE & OpenAI SSE → Gemini SSE, title-generator & countTokens helpers).
 */
import { describe, expect, it } from 'vitest';
import type { Provider, ProviderModel } from '../../../shared/api.js';
import { AnthropicStream, encodeCarry, type Json } from './anthropic.js';
import { ChatTranslator } from './chat.js';
import { ResponsesTranslator } from './responses.js';
import { SseReader } from './sse.js';
import {
  AnthropicUpstreamParser,
  GeminiEmitter,
  anthropicUpstreamRequest,
  encodeThoughtSig,
  estimateGeminiTokens,
  isTitleGeneratorRequest,
  localTitleFromRequest,
  normalizeGeminiToolSchema,
  readGeminiRequest,
  refusedAnthropicField,
} from './gemini.js';

const model: ProviderModel = {
  id: 'deepseek-v4.1-flash:1017',
  name: 'DeepSeek V4.1 Flash',
  context: 1_048_576,
  output: 32_768,
  price: { input: null, output: null, cache_read: null, cache_write: null },
  levels: ['low', 'medium', 'high', 'max'],
  default_level: 'high',
  sources: {},
  edited: [],
};

const provider = (over: Partial<Provider> = {}): Provider => ({
  id: 'fbafe487',
  name: 'Ollama',
  base_url: 'https://ollama.com',
  service: null,
  format: 'anthropic',
  key_hint: 'ol-…1234',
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
  ...over,
});

describe('Gemini request parsing (T-303)', () => {
  it('reads systemInstruction, contents, role:model functionResponse, thoughtSignature carry, images, and tools (parametersJsonSchema & legacy parameters)', () => {
    const carry = encodeCarry({ src: 'fbafe487\0deepseek-v4.1-flash:1017', as: 'sig-anth-123' });
    const req = readGeminiRequest(
      {
        systemInstruction: { parts: [{ text: 'Be helpful.' }] },
        contents: [
          { role: 'user', parts: [{ text: 'Hi' }, { inlineData: { mimeType: 'image/png', data: 'QUFB' } }] },
          {
            role: 'model',
            parts: [
              { thought: true, text: 'first thought' },
              {
                thoughtSignature: encodeThoughtSig(carry),
                functionCall: { id: 'call_1', name: 'run_command', args: { cmd: 'echo hi' } },
              },
            ],
          },
          // real agy 1.5.20 quirk: sends functionResponse in a role:'model' turn!
          {
            role: 'model',
            parts: [{ functionResponse: { id: 'call_1', name: 'run_command', response: { output: 'hi' } } }],
          },
          { role: 'user', parts: [{ text: 'Next?' }] },
        ],
        tools: [
          {
            functionDeclarations: [
              {
                name: 'run_command',
                description: 'Run shell',
                parametersJsonSchema: { type: 'object', properties: { cmd: { type: 'string' } }, required: ['cmd'] },
              },
              {
                name: 'legacy_tool',
                description: 'Legacy',
                parameters: { type: 'OBJECT', properties: { n: { type: 'INTEGER' }, tags: { type: 'ARRAY', items: { type: 'STRING' } } } },
              },
            ],
          },
        ],
        toolConfig: { functionCallingConfig: { mode: 'ANY', allowedFunctionNames: ['run_command'] } },
        generationConfig: {
          maxOutputTokens: 4096,
          temperature: 0.3,
          topP: 0.9,
          stopSequences: ['STOP'],
          thinkingConfig: { includeThoughts: true, thinkingLevel: 'HIGH' },
        },
      },
      { model: model.id, stream: true, effort: 'max', maxTokens: 32_768 },
    );
    expect(typeof req).not.toBe('string');
    if (typeof req === 'string') return;
    expect(req.system).toBe('Be helpful.');
    expect(req.maxTokens).toBe(4096);
    expect(req.temperature).toBe(0.3);
    expect(req.topP).toBe(0.9);
    expect(req.stop).toEqual(['STOP']);
    expect(req.toolChoice).toEqual({ type: 'tool', name: 'run_command' });
    expect(req.tools).toEqual([
      { name: 'run_command', description: 'Run shell', schema: { type: 'object', properties: { cmd: { type: 'string' } }, required: ['cmd'] } },
      { name: 'legacy_tool', description: 'Legacy', schema: { type: 'object', properties: { n: { type: 'integer' }, tags: { type: 'array', items: { type: 'string' } } } } },
    ]);
    // user -> assistant (thinking+tool_use) -> user (merged tool_result + 'Next?')
    expect(req.messages).toHaveLength(3);
    expect(req.messages[0]).toEqual({
      role: 'user',
      content: [
        { type: 'text', text: 'Hi' },
        { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'QUFB' } },
      ],
    });
    expect(req.messages[1]).toEqual({
      role: 'assistant',
      content: [
        { type: 'thinking', thinking: 'first thought', signature: carry },
        { type: 'tool_use', id: 'call_1', name: 'run_command', input: { cmd: 'echo hi' } },
      ],
    });
    expect(req.messages[2]).toEqual({
      role: 'user',
      content: [
        { type: 'tool_result', tool_use_id: 'call_1', content: 'hi' },
        { type: 'text', text: 'Next?' },
      ],
    });
  });

  it('normalizes numeric protobuf Type enums (agy server run 1.6.3), stringified int64 bounds, uppercase parametersJsonSchema, empty schemas, and preserves properties literally named type/nullable (T-404)', () => {
    const req = readGeminiRequest(
      {
        contents: [{ role: 'user', parts: [{ text: 'run tools' }] }],
        tools: [
          {
            functionDeclarations: [
              {
                // Exact wire shape captured from agy server run 1.6.3 on gemini-4-neon-xhigh
                name: 'read_file',
                description: 'Read a file',
                parameters: {
                  type: 6,
                  properties: {
                    Path: { type: 1, minLength: '1', description: 'Absolute path' },
                    StartLine: { type: 3, minimum: 1 },
                    FPS: { type: 2 },
                    IsDaemon: { type: 4 },
                    Tags: { type: 5, items: { type: 1 }, minItems: '1', maxItems: '12' },
                    Nested: {
                      type: 6,
                      properties: {
                        type: { type: 1, enum: ['a', 'b'] },
                        nullable: { type: 4, description: 'literal property named nullable' },
                        minLength: { type: 3 },
                      },
                      required: ['type'],
                    },
                  },
                  required: ['Path'],
                },
              },
              {
                // parametersJsonSchema with uppercase Gemini types, TYPE_ prefix, array types, and $defs
                name: 'upper_pjs',
                description: 'Uppercase PJS',
                parametersJsonSchema: {
                  $schema: 'https://json-schema.org/draft/2020-12/schema',
                  type: 'OBJECT',
                  additionalProperties: false,
                  properties: {
                    kind: { type: ['STRING', 'NULL'], nullable: true },
                    count: { type: 'TYPE_INTEGER', maxLength: '10' },
                    meta: { $ref: '#/$defs/Meta' },
                  },
                  $defs: {
                    Meta: { type: 'TYPE_OBJECT', properties: { flag: { type: 'BOOLEAN' } } },
                  },
                },
              },
              {
                // Empty parametersJsonSchema with non-empty parameters fallback
                name: 'empty_pjs_with_params',
                description: 'Fallback to parameters',
                parametersJsonSchema: {},
                parameters: { type: 6, properties: { q: { type: 1 } }, required: ['q'] },
              },
              {
                // Empty schema / missing type / TYPE_UNSPECIFIED (0)
                name: 'zero_args',
                description: 'No args',
                parametersJsonSchema: {},
              },
              {
                name: 'unspecified_root',
                description: 'Unspecified type 0',
                parameters: { type: 0, properties: { x: { type: '7' } } },
              },
            ],
          },
        ],
      },
      { model: model.id, level: 'high', stream: true, session: 's-404' },
    );
    expect(typeof req).not.toBe('string');
    if (typeof req === 'string') return;

    expect(req.tools[0].schema).toEqual({
      type: 'object',
      properties: {
        Path: { type: 'string', minLength: 1, description: 'Absolute path' },
        StartLine: { type: 'integer', minimum: 1 },
        FPS: { type: 'number' },
        IsDaemon: { type: 'boolean' },
        Tags: { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: 12 },
        Nested: {
          type: 'object',
          properties: {
            type: { type: 'string', enum: ['a', 'b'] },
            nullable: { type: 'boolean', description: 'literal property named nullable' },
            minLength: { type: 'integer' },
          },
          required: ['type'],
        },
      },
      required: ['Path'],
    });
    expect(req.tools[1].schema).toEqual({
      $schema: 'https://json-schema.org/draft/2020-12/schema',
      type: 'object',
      additionalProperties: false,
      properties: {
        kind: { type: ['string', 'null'] },
        count: { type: 'integer', maxLength: 10 },
        meta: { $ref: '#/$defs/Meta' },
      },
      $defs: {
        Meta: { type: 'object', properties: { flag: { type: 'boolean' } } },
      },
    });
    expect(req.tools[2].schema).toEqual({ type: 'object', properties: { q: { type: 'string' } }, required: ['q'] });
    expect(req.tools[3].schema).toEqual({ type: 'object', properties: {} });
    expect(req.tools[4].schema).toEqual({ type: 'object', properties: { x: { type: 'null' } } });

    const built = anthropicUpstreamRequest(req, {
      provider: provider({ name: 'Wokey AI', base_url: 'https://api.wokey.ai' }),
      model,
      service: null,
      level: 'high',
      drop: new Set(),
      src: 'p1/m1',
      session: 's-404',
    });
    const outTools = built.body.tools as Array<{ name: string; input_schema: Json }>;
    expect(outTools).toHaveLength(5);
    for (const t of outTools) {
      expect(t.input_schema.type, t.name).toBe('object');
      expect(t.input_schema.$schema, t.name).toBeUndefined();
    }
    expect(normalizeGeminiToolSchema({ type: 'TYPE_UNSPECIFIED' })).toEqual({ type: 'object', properties: {} });
  });

  it('detects title-generator requests and synthesizes a short local title; estimates tokens', () => {
    const titleReq = {
      systemInstruction: { parts: [{ text: 'You are a conversation title generator. Return a 3-5 word title.' }] },
      contents: [{ role: 'user', parts: [{ text: 'Fix login redirect bug on Safari\nMore details here' }] }],
    };
    expect(isTitleGeneratorRequest(titleReq)).toBe(true);
    expect(localTitleFromRequest(titleReq)).toBe('Fix login redirect bug on');
    expect(isTitleGeneratorRequest({ systemInstruction: { parts: [{ text: 'You are an assistant.' }] }, contents: [] })).toBe(false);
    expect(estimateGeminiTokens(titleReq)).toBeGreaterThan(5);
  });
});

describe('Anthropic upstream request builder & refusal drop (T-303)', () => {
  it('applies levelBody, omits default auto tool_choice, unwraps carry thinking signature, drops foreign thinking, and detects refused fields', () => {
    const src = 'fbafe487\0deepseek-v4.1-flash:1017';
    const carry = encodeCarry({ src, as: 'real-anth-sig' });
    const req = readGeminiRequest(
      {
        systemInstruction: { parts: [{ text: 'sys' }] },
        contents: [
          { role: 'user', parts: [{ text: 'go' }] },
          {
            role: 'model',
            parts: [
              { thought: true, text: 'plan' },
              { thoughtSignature: encodeThoughtSig(carry), text: 'done' },
            ],
          },
          { role: 'user', parts: [{ text: 'again' }] },
        ],
        tools: [{ functionDeclarations: [{ name: 't1', description: 'd', parametersJsonSchema: { type: 'object' } }] }],
        toolConfig: { functionCallingConfig: { mode: 'AUTO' } },
      },
      { model: model.id, stream: true, effort: 'high', maxTokens: 32_768 },
    );
    expect(typeof req).not.toBe('string');
    if (typeof req === 'string') return;

    const built = anthropicUpstreamRequest(req, {
      provider: provider({ sticky: false }),
      model,
      service: null,
      level: 'high',
      drop: new Set(),
      src,
      session: '',
    });
    expect(built.body.model).toBe('deepseek-v4.1-flash:1017');
    expect(built.body.stream).toBe(true);
    // default 'auto' tool_choice omitted for Ollama compatibility
    expect(built.body.tool_choice).toBeUndefined();
    // carry signature unwrapped to native Anthropic thinking signature
    const msgs = built.body.messages as Array<{ role: string; content: Array<Record<string, unknown>> }>;
    expect(msgs[1].content[0]).toEqual({ type: 'thinking', thinking: 'plan', signature: 'real-anth-sig' });

    expect(refusedAnthropicField('Unsupported parameter: thinking', { ...built.body, thinking: { type: 'adaptive' } }, new Set())).toBe('thinking');
    expect(refusedAnthropicField('Unsupported parameter: thinking', { ...built.body, thinking: { type: 'adaptive' } }, new Set(['thinking']))).toBeNull();
    expect(refusedAnthropicField('Unknown field `tool_choice`', { ...built.body, tool_choice: { type: 'any' } }, new Set())).toBe('tool_choice');
  });
});

describe('Anthropic / OpenAI Chat / OpenAI Responses streams → Gemini SSE (T-303)', () => {
  it('Anthropic SSE with thinking + signature + tool_use + text → Gemini SSE with qedb1 carry thoughtSignature', () => {
    const chunks: Json[] = [];
    const emitter = new GeminiEmitter((c) => chunks.push(c));
    const parser = new AnthropicUpstreamParser(emitter.emit, 'fbafe487\0deepseek-v4.1-flash:1017');
    const sse = [
      'event: message_start\ndata: {"type":"message_start","message":{"id":"m1","usage":{"input_tokens":120,"cache_read_input_tokens":40}}}\n\n',
      'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"thinking","thinking":""}}\n\n',
      'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"Step 1"}}\n\n',
      'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"signature_delta","signature":"anth-sig-xyz"}}\n\n',
      'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n',
      'event: content_block_start\ndata: {"type":"content_block_start","index":1,"content_block":{"type":"tool_use","id":"tu_1","name":"read_file","input":{}}}\n\n',
      'event: content_block_delta\ndata: {"type":"content_block_delta","index":1,"delta":{"type":"input_json_delta","partial_json":"{\\"path\\":\\"a.ts\\"}"}}\n\n',
      'event: content_block_stop\ndata: {"type":"content_block_stop","index":1}\n\n',
      'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"tool_use"},"usage":{"output_tokens":35}}\n\n',
      'event: message_stop\ndata: {"type":"message_stop"}\n\n',
    ].join('');
    const reader = new SseReader((ev) => parser.event(JSON.parse(ev.data)));
    reader.push(sse);
    reader.end();

    const parts = chunks.flatMap((c) => (c.candidates as Array<{ content?: { parts?: Json[] } }>)?.[0]?.content?.parts ?? []);
    expect(parts.some((p) => p.thought === true && p.text === 'Step 1')).toBe(true);
    const sigPart = parts.find((p) => typeof p.thoughtSignature === 'string');
    expect(sigPart).toBeDefined();
    const decodedSig = Buffer.from(String(sigPart!.thoughtSignature), 'base64').toString('utf8');
    expect(decodedSig).toContain('qedb1.');
    expect(Buffer.from(decodedSig.slice(6), 'base64url').toString('utf8')).toContain('anth-sig-xyz');
    const fcPart = parts.find((p) => p.functionCall);
    expect(fcPart?.functionCall).toEqual({ id: 'tu_1', name: 'read_file', args: { path: 'a.ts' } });
    const last = chunks[chunks.length - 1];
    expect((last.candidates as Array<{ finishReason?: string }>)[0].finishReason).toBe('STOP');
    expect(last.usageMetadata).toMatchObject({ promptTokenCount: 160, cachedContentTokenCount: 40, candidatesTokenCount: 35 });
  });

  it('OpenAI Chat SSE (reasoning_content + text) → Gemini SSE via ChatTranslator + GeminiEmitter', () => {
    const chunks: Json[] = [];
    const emitter = new GeminiEmitter((c) => chunks.push(c));
    const tr = new ChatTranslator(new AnthropicStream(emitter.emit, 'deepseek-chat'), 'chat0001\0deepseek-chat');
    const sse = [
      'data: {"id":"c1","choices":[{"index":0,"delta":{"role":"assistant","reasoning_content":"Thinking..."},"finish_reason":null}]}\n\n',
      'data: {"id":"c1","choices":[{"index":0,"delta":{"content":"Hello!"},"finish_reason":null}]}\n\n',
      'data: {"id":"c1","choices":[{"index":0,"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":50,"completion_tokens":12}}\n\n',
      'data: [DONE]\n\n',
    ].join('');
    const reader = new SseReader((ev) => {
      if (ev.data !== '[DONE]') tr.chunk(JSON.parse(ev.data));
    });
    reader.push(sse);
    reader.end();
    tr.end();

    const parts = chunks.flatMap((c) => (c.candidates as Array<{ content?: { parts?: Json[] } }>)?.[0]?.content?.parts ?? []);
    expect(parts.some((p) => p.thought === true && p.text === 'Thinking...')).toBe(true);
    expect(parts.some((p) => p.text === 'Hello!' && !p.thought)).toBe(true);
    const sigPart = parts.find((p) => typeof p.thoughtSignature === 'string');
    expect(sigPart).toBeDefined();
    const decodedSig = Buffer.from(String(sigPart!.thoughtSignature), 'base64').toString('utf8');
    expect(decodedSig).toContain('qedb1.');
    expect(Buffer.from(decodedSig.slice(6), 'base64url').toString('utf8')).toContain('reasoning_content');
  });

  it('OpenAI Responses SSE (reasoning encrypted_content + output_text) → Gemini SSE via ResponsesTranslator + GeminiEmitter', () => {
    const chunks: Json[] = [];
    const emitter = new GeminiEmitter((c) => chunks.push(c));
    const tr = new ResponsesTranslator(new AnthropicStream(emitter.emit, 'gpt-5'), 'resp0001\0gpt-5');
    const sse = [
      'event: response.created\ndata: {"type":"response.created","response":{"id":"r1"}}\n\n',
      'event: response.reasoning_summary_text.delta\ndata: {"type":"response.reasoning_summary_text.delta","delta":"Brief plan"}\n\n',
      'event: response.output_item.done\ndata: {"type":"response.output_item.done","item":{"type":"reasoning","id":"rs_1","encrypted_content":"enc-blob-999","summary":[{"type":"summary_text","text":"Brief plan"}]}}\n\n',
      'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"Answer!"}\n\n',
      'event: response.completed\ndata: {"type":"response.completed","response":{"id":"r1","status":"completed","usage":{"input_tokens":80,"output_tokens":15}}}\n\n',
    ].join('');
    const reader = new SseReader((ev) => tr.event(JSON.parse(ev.data)));
    reader.push(sse);
    reader.end();
    tr.end();

    const parts = chunks.flatMap((c) => (c.candidates as Array<{ content?: { parts?: Json[] } }>)?.[0]?.content?.parts ?? []);
    expect(parts.some((p) => p.thought === true && p.text === 'Brief plan')).toBe(true);
    expect(parts.some((p) => p.text === 'Answer!' && !p.thought)).toBe(true);
    const sigPart = parts.find((p) => typeof p.thoughtSignature === 'string');
    expect(sigPart).toBeDefined();
    const decodedSig = Buffer.from(String(sigPart!.thoughtSignature), 'base64').toString('utf8');
    expect(decodedSig).toContain('qedb1.');
    expect(Buffer.from(decodedSig.slice(6), 'base64url').toString('utf8')).toContain('enc-blob-999');
  });
});
