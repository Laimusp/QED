/**
 * Google Gemini Developer API ↔ QED Bridge IR (`ARequest` / Anthropic SSE `Emit`), plus Anthropic Messages upstream
 * request building and SSE parsing (T-303).
 *
 * Live wire shapes verified on `agy.exe` 1.5.20 (02.12.2026):
 * - Requests go to `POST /v1beta/models/<model>:streamGenerateContent?alt=sse` (or `:generateContent`, `:countTokens`).
 * - `tools[].functionDeclarations[]` carry standard JSON Schema in `parametersJsonSchema` (fallback: Gemini `parameters`
 *   with uppercase types like `"OBJECT"` / `"STRING"`).
 * - `agy` sends `functionResponse` parts in a `contents` item whose `role` may be `"model"` (not only `"user"` or
 *   `"function"`!) — so any item containing `functionResponse` parts is mapped to `user` `tool_result` blocks.
 * - `agy` preserves `thought: true` text parts AND `thoughtSignature` (base64 bytes) across both tool-call turns and
 *   multi-turn text chats, attaching `thoughtSignature` to the following `functionCall` or `text` part. We encode
 *   upstream reasoning carries (`qedb1.…`, including Anthropic `as` signatures, Chat `reasoning_content`, Responses
 *   `encrypted_content`) in `thoughtSignature` (UTF-8 → base64) and restore them on subsequent turns.
 * - `agy` sends a parallel title-generation request (`systemInstruction` starting with
 *   `"You are a conversation title generator"`): answered locally without spending provider tokens or concurrency slots.
 */
import { randomBytes } from 'node:crypto';
import type { Provider, ProviderModel, ThinkLevel } from '../../../shared/api.js';
import { deepMerge, effectiveSticky, mergeHeaders, withRoute, withSession } from '../launch.js';
import { levelBody } from '../probe.js';
import type { ServiceInfo } from '../types.js';
import {
  decodeCarry,
  encodeCarry,
  isObj,
  type AMessage,
  type ARequest,
  type ATool,
  type AUsage,
  type Block,
  type Emit,
  type Json,
  type StopReason,
} from './anthropic.js';
import { StreamFailure, ZERO } from './chat.js';
import { plainSchema } from './schema.js';

const str = (v: unknown): string => (typeof v === 'string' ? v : '');
const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);

/** Gemini Developer API optional fields an Anthropic-format upstream may reject on 400/422. */
export type AnthropicDropField = 'thinking' | 'output_config' | 'tool_choice' | 'temperature' | 'top_p' | 'stop_sequences' | 'max_tokens';

const ANTHROPIC_DROP_KEYS: Record<AnthropicDropField, readonly string[]> = {
  thinking: ['thinking'],
  output_config: ['output_config'],
  tool_choice: ['tool_choice'],
  temperature: ['temperature'],
  top_p: ['top_p'],
  stop_sequences: ['stop_sequences'],
  max_tokens: ['max_tokens'],
};

/** Default `max_tokens` when neither `agy` nor provider model specifies one (Anthropic Messages requires `max_tokens`). */
export const DEFAULT_ANTHROPIC_MAX_TOKENS = 16_384;
const MEDIA_TOKENS = 1600;

/** Protobuf enum values of `google.ai.generativelanguage.v1beta.Type` / `google.cloud.aiplatform.v1.Type` (observed live on `agy server run` 1.6.3, T-404). */
const GEMINI_PROTO_TYPES: Readonly<Record<number, string>> = {
  1: 'string',
  2: 'number',
  3: 'integer',
  4: 'boolean',
  5: 'array',
  6: 'object',
  7: 'null',
};

const JSON_SCHEMA_TYPES = new Set(['string', 'number', 'integer', 'boolean', 'array', 'object', 'null']);
/** Protobuf `int64` JSON Schema keywords that proto-JSON encodes as decimal strings (`"1"`, `"12"`). */
const INT64_SCHEMA_KEYS = new Set(['minItems', 'maxItems', 'minLength', 'maxLength', 'minProperties', 'maxProperties']);
const SCHEMA_MAP_KEYS = new Set(['properties', 'patternProperties', '$defs', 'definitions', 'dependentSchemas']);
const SCHEMA_SINGLE_KEYS = new Set(['additionalItems', 'contains', 'not', 'if', 'then', 'else', 'propertyNames', 'unevaluatedItems', 'unevaluatedProperties']);
const SCHEMA_LIST_KEYS = new Set(['anyOf', 'oneOf', 'allOf', 'prefixItems']);

function normalizeSchemaType(val: unknown): string | string[] | undefined {
  const one = (v: unknown): string | null => {
    if (typeof v === 'number' && Number.isInteger(v)) return GEMINI_PROTO_TYPES[v] ?? null;
    if (typeof v !== 'string') return null;
    const trimmed = v.trim();
    if (/^\d+$/.test(trimmed)) return GEMINI_PROTO_TYPES[Number(trimmed)] ?? null;
    const low = trimmed.toLowerCase().replace(/^type_/, '');
    return JSON_SCHEMA_TYPES.has(low) ? low : null;
  };
  if (Array.isArray(val)) {
    const list = [...new Set(val.map(one).filter((t): t is string => t !== null))];
    return list.length === 1 ? list[0] : list.length > 1 ? list : undefined;
  }
  return one(val) ?? undefined;
}

/** Normalizes a Gemini `Schema` or JSON Schema node recursively into standard JSON Schema without altering property names. */
function normalizeSchemaNode(v: unknown, depth = 0): Json {
  if (!isObj(v) || depth > 40) return {};
  const out: Json = {};
  for (const [k, val] of Object.entries(v)) {
    if (k === 'nullable') continue;
    if (k === 'type') {
      const t = normalizeSchemaType(val);
      if (t !== undefined) out.type = t;
      continue;
    }
    if (INT64_SCHEMA_KEYS.has(k)) {
      if (typeof val === 'number' && Number.isInteger(val) && val >= 0) out[k] = val;
      else if (typeof val === 'string' && /^\d+$/.test(val.trim())) {
        const n = Number(val.trim());
        if (Number.isSafeInteger(n)) out[k] = n;
      }
      continue;
    }
    if (SCHEMA_MAP_KEYS.has(k)) {
      if (isObj(val)) {
        const mapped: Json = {};
        for (const [pk, pv] of Object.entries(val)) {
          mapped[pk] = isObj(pv) ? normalizeSchemaNode(pv, depth + 1) : pv;
        }
        out[k] = mapped;
      }
      continue;
    }
    if (k === 'additionalProperties') {
      out[k] = isObj(val) ? normalizeSchemaNode(val, depth + 1) : val;
      continue;
    }
    if (k === 'items') {
      if (Array.isArray(val)) out[k] = val.map((it) => (isObj(it) ? normalizeSchemaNode(it, depth + 1) : it));
      else if (isObj(val)) out[k] = normalizeSchemaNode(val, depth + 1);
      continue;
    }
    if (SCHEMA_SINGLE_KEYS.has(k)) {
      out[k] = isObj(val) ? normalizeSchemaNode(val, depth + 1) : val;
      continue;
    }
    if (SCHEMA_LIST_KEYS.has(k)) {
      if (Array.isArray(val)) out[k] = val.map((it) => (isObj(it) ? normalizeSchemaNode(it, depth + 1) : it));
      continue;
    }
    out[k] = val;
  }
  return out;
}

/**
 * Normalizes a Gemini `functionDeclaration` parameter schema (`parametersJsonSchema` or `parameters`) into a valid
 * JSON Schema root object (`type: 'object'`, lowercase types, integer bounds). Handles numeric protobuf `Type` enums
 * (`1`..`7`, observed on `agy server run` 1.6.3), uppercase/prefixed `Type` names (`OBJECT`, `TYPE_STRING`), empty or
 * missing root `type`, and protobuf stringified `int64` bounds (`minLength: "1"`, `maxItems: "12"`).
 */
export function normalizeGeminiToolSchema(v: unknown): Json {
  const out = isObj(v) ? normalizeSchemaNode(v) : {};
  out.type = 'object';
  if (!isObj(out.properties) && !Array.isArray(out.anyOf) && !Array.isArray(out.oneOf) && !Array.isArray(out.allOf)) {
    out.properties = {};
  }
  return out;
}

/** Extracts joined text from Gemini `systemInstruction` (`{ parts: [{ text }] }` or string). */
export function geminiSystemText(v: unknown): string {
  if (typeof v === 'string') return v;
  if (!isObj(v) || !Array.isArray(v.parts)) return '';
  return v.parts
    .filter((p): p is Json => isObj(p) && typeof p.text === 'string' && p.text.length > 0)
    .map((p) => p.text as string)
    .join('\n\n');
}

/** True for `agy`'s internal parallel title-generation request (QED titles chats itself, T-245). */
export function isTitleGeneratorRequest(body: unknown): boolean {
  if (!isObj(body)) return false;
  return geminiSystemText(body.systemInstruction).trimStart().startsWith('You are a conversation title generator');
}

/** Short local title extracted from the user's message in a title-generation request. */
export function localTitleFromRequest(body: unknown): string {
  if (isObj(body) && Array.isArray(body.contents)) {
    for (const c of body.contents) {
      if (!isObj(c) || !Array.isArray(c.parts)) continue;
      for (const p of c.parts) {
        if (!isObj(p) || typeof p.text !== 'string') continue;
        const clean = p.text.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
        if (clean) {
          const words = clean.split(' ').slice(0, 5).join(' ');
          return words.slice(0, 60);
        }
      }
    }
  }
  return 'New Conversation';
}

/** Decodes a Gemini base64 `thoughtSignature` into our UTF-8 carry string (or null if not valid UTF-8 / empty). */
function decodeThoughtSig(sig: unknown): string | null {
  if (typeof sig !== 'string' || !sig.trim()) return null;
  try {
    const text = Buffer.from(sig, 'base64').toString('utf8');
    return text || null;
  } catch {
    return null;
  }
}

/** Encodes a carry/signature UTF-8 string into Gemini `thoughtSignature` base64 bytes. */
export function encodeThoughtSig(sig: string): string {
  return Buffer.from(sig, 'utf8').toString('base64');
}

/** Converts a Gemini `inlineData` or `fileData` part into an Anthropic content block. */
function mediaBlockOf(part: Json): Block | null {
  if (isObj(part.inlineData) && typeof part.inlineData.data === 'string') {
    const mime = str(part.inlineData.mimeType) || 'application/octet-stream';
    const data = part.inlineData.data;
    if (mime.startsWith('image/')) return { type: 'image', source: { type: 'base64', media_type: mime, data } };
    if (mime.startsWith('text/')) {
      try {
        return { type: 'text', text: Buffer.from(data, 'base64').toString('utf8') };
      } catch {
        return null;
      }
    }
    return { type: 'document', source: { type: 'base64', media_type: mime, data } };
  }
  if (isObj(part.fileData) && typeof part.fileData.fileUri === 'string') {
    const mime = str(part.fileData.mimeType) || 'application/octet-stream';
    const url = part.fileData.fileUri;
    if (/^https?:\/\//i.test(url)) {
      if (mime.startsWith('image/')) return { type: 'image', source: { type: 'url', url } };
      return { type: 'document', source: { type: 'url', url } };
    }
    return { type: 'text', text: `[file: ${url}]` };
  }
  return null;
}

/** Serializes a Gemini `functionResponse.response` object into text (preferring `output` / `result` / `error`). */
function functionResponseText(resp: unknown): string {
  if (typeof resp === 'string') return resp;
  if (!isObj(resp)) return resp == null ? '' : JSON.stringify(resp);
  const keys = Object.keys(resp);
  if (keys.length === 1 && typeof resp.output === 'string') return resp.output;
  if (keys.length === 1 && typeof resp.result === 'string') return resp.result;
  if (keys.length === 1 && typeof resp.error === 'string') return resp.error;
  if (typeof resp.output === 'string' && !resp.error) return resp.output;
  return JSON.stringify(resp);
}

/** Maps Gemini `thinkingConfig` into QED `ThinkLevel` when the session did not pick one explicitly. */
function geminiLevelOf(gen: Json | null): ThinkLevel | null {
  const tc = gen && isObj(gen.thinkingConfig) ? gen.thinkingConfig : null;
  if (!tc) return null;
  if (typeof tc.thinkingBudget === 'number' && tc.thinkingBudget === 0) return 'off';
  const raw = typeof tc.thinkingLevel === 'string' ? tc.thinkingLevel.trim().toLowerCase() : '';
  if (raw === 'minimal') return 'minimal';
  if (raw === 'low') return 'low';
  if (raw === 'medium') return 'medium';
  if (raw === 'high') return 'high';
  if (raw === 'xhigh' || raw === 'extra_high' || raw === 'extra') return 'xhigh';
  if (raw === 'max') return 'max';
  return null;
}

/** Appends a message to `out`, merging consecutive same-role messages (Anthropic requires alternating user/assistant). */
function pushMessage(out: AMessage[], role: 'user' | 'assistant', blocks: Block[]): void {
  if (!blocks.length) return;
  const last = out[out.length - 1];
  if (last && last.role === role) {
    last.content.push(...blocks);
  } else {
    out.push({ role, content: [...blocks] });
  }
}

export interface ReadGeminiOptions {
  /** Target provider model id (`ProviderModel.id`). */
  model: string;
  /** Session's explicit thinking level (or model default); overrides Gemini `thinkingConfig`. */
  level: ThinkLevel | null;
  /** True for `:streamGenerateContent`, false for `:generateContent`. */
  stream: boolean;
  /** Session id for stickiness. */
  session: string | null;
}

/**
 * Translates a Gemini Developer API `GenerateContentRequest` JSON body into QED's internal `ARequest`.
 * Returns a human-readable Russian error string if the body is malformed.
 */
export function readGeminiRequest(v: unknown, opts: ReadGeminiOptions): ARequest | string {
  if (!isObj(v)) return 'тело запроса Gemini — не объект JSON';
  const contents = Array.isArray(v.contents) ? v.contents : [];
  if (!contents.length) return 'в запросе Gemini нет сообщений (contents)';

  const messages: AMessage[] = [];
  /** FIFO queue of emitted tool_use ids by function name, for functionResponses without an explicit id. */
  const pendingByName = new Map<string, string[]>();
  let callSeq = 0;

  for (const rawContent of contents) {
    if (!isObj(rawContent)) continue;
    const parts = Array.isArray(rawContent.parts) ? rawContent.parts.filter(isObj) : [];
    if (!parts.length) continue;
    const role = str(rawContent.role).toLowerCase() || 'user';
    const hasFuncResp = parts.some((p) => isObj(p.functionResponse));

    if (hasFuncResp) {
      // Live fact (agy 1.5.20): agy may put functionResponse parts under role="model"! Always emit as user tool_result.
      const userBlocks: Block[] = [];
      for (const p of parts) {
        if (isObj(p.functionResponse)) {
          const fr = p.functionResponse;
          const name = str(fr.name);
          let id = str(fr.id);
          if (!id && name) {
            const q = pendingByName.get(name);
            if (q?.length) id = q.shift()!;
          }
          if (!id) id = `call_agy_${++callSeq}`;
          const text = functionResponseText(fr.response);
          const extraBlocks: Block[] = [];
          if (Array.isArray(fr.parts)) {
            for (const sub of fr.parts) {
              if (!isObj(sub)) continue;
              const mb = mediaBlockOf(sub);
              if (mb) extraBlocks.push(mb);
              else if (typeof sub.text === 'string' && sub.text) extraBlocks.push({ type: 'text', text: sub.text });
            }
          }
          const isError = isObj(fr.response) && typeof fr.response.error === 'string' && fr.response.error.length > 0 && !fr.response.output;
          const content: string | Block[] = extraBlocks.length
            ? [...(text ? [{ type: 'text', text }] : []), ...extraBlocks]
            : text || '(empty)';
          userBlocks.push({ type: 'tool_result', tool_use_id: id, content, ...(isError ? { is_error: true } : {}) });
        } else if (typeof p.text === 'string' && p.text) {
          userBlocks.push({ type: 'text', text: p.text });
        } else {
          const mb = mediaBlockOf(p);
          if (mb) userBlocks.push(mb);
        }
      }
      pushMessage(messages, 'user', userBlocks);
      continue;
    }

    if (role === 'model' || role === 'assistant') {
      const thoughtTexts: string[] = [];
      const carrySigs: string[] = [];
      const bodyBlocks: Block[] = [];
      for (const p of parts) {
        const sig = decodeThoughtSig(p.thoughtSignature);
        if (sig && !carrySigs.includes(sig)) carrySigs.push(sig);
        if (p.thought === true) {
          if (typeof p.text === 'string' && p.text) thoughtTexts.push(p.text);
          continue;
        }
        if (isObj(p.functionCall)) {
          const fc = p.functionCall;
          const name = str(fc.name);
          if (!name) continue;
          const id = str(fc.id) || `call_agy_${++callSeq}`;
          const q = pendingByName.get(name) ?? [];
          q.push(id);
          pendingByName.set(name, q);
          bodyBlocks.push({ type: 'tool_use', id, name, input: isObj(fc.args) ? fc.args : {} });
          continue;
        }
        if (typeof p.text === 'string' && p.text) {
          bodyBlocks.push({ type: 'text', text: p.text });
        }
      }
      const assistantBlocks: Block[] = [];
      // Reconstruct thinking blocks with their carry signatures first (Anthropic & Chat/Responses expect thinking before text/tools)
      if (carrySigs.length) {
        assistantBlocks.push({ type: 'thinking', thinking: thoughtTexts.join('\n\n'), signature: carrySigs[0] });
        for (const extra of carrySigs.slice(1)) {
          assistantBlocks.push({ type: 'thinking', thinking: '', signature: extra });
        }
      } else if (thoughtTexts.length) {
        assistantBlocks.push({ type: 'thinking', thinking: thoughtTexts.join('\n\n'), signature: '' });
      }
      assistantBlocks.push(...bodyBlocks);
      pushMessage(messages, 'assistant', assistantBlocks);
      continue;
    }

    // Standard user message
    const userBlocks: Block[] = [];
    for (const p of parts) {
      if (typeof p.text === 'string' && p.text) userBlocks.push({ type: 'text', text: p.text });
      else {
        const mb = mediaBlockOf(p);
        if (mb) userBlocks.push(mb);
      }
    }
    pushMessage(messages, 'user', userBlocks);
  }

  // Tools
  const tools: ATool[] = [];
  if (Array.isArray(v.tools)) {
    for (const t of v.tools) {
      if (!isObj(t) || !Array.isArray(t.functionDeclarations)) continue;
      for (const d of t.functionDeclarations) {
        if (!isObj(d) || typeof d.name !== 'string' || !d.name) continue;
        const hasPjs = isObj(d.parametersJsonSchema) && Object.keys(d.parametersJsonSchema).length > 0;
        const hasParams = isObj(d.parameters) && Object.keys(d.parameters).length > 0;
        const rawSchema = hasPjs ? d.parametersJsonSchema : hasParams ? d.parameters : (d.parametersJsonSchema ?? d.parameters);
        tools.push({ name: d.name, description: str(d.description), schema: normalizeGeminiToolSchema(rawSchema) });
      }
    }
  }

  // Tool choice
  let toolChoice: Json | null = null;
  if (isObj(v.toolConfig) && isObj(v.toolConfig.functionCallingConfig)) {
    const fcc = v.toolConfig.functionCallingConfig;
    const mode = str(fcc.mode).toUpperCase();
    const allowed = Array.isArray(fcc.allowedFunctionNames) ? fcc.allowedFunctionNames.filter((x): x is string => typeof x === 'string' && !!x) : [];
    if (mode === 'NONE') toolChoice = { type: 'none' };
    else if (mode === 'ANY') toolChoice = allowed.length === 1 ? { type: 'tool', name: allowed[0] } : { type: 'any' };
    else if (mode === 'AUTO') toolChoice = { type: 'auto' };
  }

  const gen = isObj(v.generationConfig) ? v.generationConfig : null;
  const maxTokens = gen && typeof gen.maxOutputTokens === 'number' && gen.maxOutputTokens > 0 ? Math.floor(gen.maxOutputTokens) : null;
  const temperature = gen && typeof gen.temperature === 'number' && Number.isFinite(gen.temperature) ? gen.temperature : null;
  const topP = gen && typeof gen.topP === 'number' && Number.isFinite(gen.topP) ? gen.topP : null;
  const stop = gen && Array.isArray(gen.stopSequences) ? gen.stopSequences.filter((s): s is string => typeof s === 'string' && s.length > 0) : [];

  return {
    model: opts.model,
    system: geminiSystemText(v.systemInstruction),
    messages,
    tools,
    toolChoice,
    parallel: true,
    maxTokens,
    stream: opts.stream,
    temperature,
    topP,
    stop,
    level: opts.level ?? geminiLevelOf(gen),
    session: opts.session,
  };
}

/** Rough token estimate for `:countTokens` (~4 chars/token, media counted flat). */
export function estimateGeminiTokens(body: unknown): number {
  let media = 0;
  const text = JSON.stringify(body ?? {}, (_k, val: unknown) => {
    if (isObj(val) && isObj(val.inlineData) && typeof val.inlineData.data === 'string') {
      media++;
      return null;
    }
    return val;
  });
  return Math.ceil(text.length / 4) + media * MEDIA_TOKENS;
}

// ---------- Anthropic upstream body builder & refusal detection ----------------------------------------------------

/** Detects an optional Anthropic body field rejected by an Anthropic-compatible upstream (e.g. Ollama). */
export function refusedAnthropicField(words: string, body: Json, dropped: ReadonlySet<AnthropicDropField>): AnthropicDropField | null {
  const w = words.toLowerCase();
  if (!/(unsupported|not supported|unknown|unrecognized|not allowed|not permitted|extra (fields|inputs)|does not support|invalid|isn't supported|is not available)/.test(w)) {
    return null;
  }
  const has = (f: AnthropicDropField, re: RegExp) => (re.test(w) && !dropped.has(f) && ANTHROPIC_DROP_KEYS[f].some((k) => k in body) ? f : null);
  return (
    has('output_config', /output_config|\beffort\b/) ??
    has('thinking', /\bthinking\b|budget_tokens/) ??
    has('tool_choice', /tool_choice/) ??
    has('temperature', /temperature/) ??
    has('top_p', /top_p/) ??
    has('stop_sequences', /stop_sequences?/) ??
    has('max_tokens', /max_tokens/)
  );
}

/**
 * Builds an Anthropic Messages API request body and extra headers from normalized `ARequest`, applying provider
 * route, custom body/headers, stickiness, model output cap, thinking level, and learned dropped fields.
 */
export function anthropicUpstreamRequest(
  r: ARequest,
  o: {
    provider: Provider;
    model: ProviderModel | null;
    service: ServiceInfo | null;
    level: ThinkLevel | null;
    drop: ReadonlySet<AnthropicDropField>;
    src: string;
    session: string;
  },
): { url: string; body: Json; headers: Record<string, string> } {
  const { provider: p, model, service, drop, src } = o;
  // Filter assistant thinking blocks: keep only those carrying an authentic Anthropic signature from the same provider/model
  const messages: Json[] = [];
  for (const m of r.messages) {
    if (m.role === 'system') continue;
    if (m.role === 'assistant') {
      const blocks: Block[] = [];
      for (const b of m.content) {
        if (b.type === 'thinking') {
          const carry = decodeCarry(b.signature, src);
          if (carry?.as) blocks.push({ type: 'thinking', thinking: str(b.thinking), signature: carry.as });
          continue;
        }
        blocks.push(b);
      }
      if (!blocks.length) continue;
      messages.push({ role: 'assistant', content: blocks });
    } else {
      if (!m.content.length) continue;
      messages.push({ role: 'user', content: m.content });
    }
  }
  // Ensure alternating roles after any thinking-only assistant message was skipped
  const normalized: Json[] = [];
  for (const m of messages) {
    const last = normalized[normalized.length - 1];
    if (last && last.role === m.role) {
      (last.content as Block[]).push(...(m.content as Block[]));
    } else {
      normalized.push(m);
    }
  }

  let maxTokens = r.maxTokens ?? DEFAULT_ANTHROPIC_MAX_TOKENS;
  if (model?.output && maxTokens > model.output) maxTokens = model.output;

  let body: Json = {
    model: r.model,
    max_tokens: maxTokens,
    messages: normalized,
    stream: true,
  };
  if (r.system) body.system = r.system;
  if (r.tools.length) {
    body.tools = r.tools.map((t) => ({
      name: t.name,
      description: t.description,
      input_schema: plainSchema(normalizeGeminiToolSchema(t.schema)),
    }));
    // Omit default `auto` tool_choice: services like Ollama cloud reject `tool_choice` altogether
    if (r.toolChoice && r.toolChoice.type !== 'auto' && !drop.has('tool_choice')) {
      body.tool_choice = r.toolChoice;
    }
  }
  if (r.temperature !== null && !drop.has('temperature')) body.temperature = r.temperature;
  if (r.topP !== null && !drop.has('top_p')) body.top_p = r.topP;
  if (r.stop.length && !drop.has('stop_sequences')) body.stop_sequences = r.stop;

  // Apply thinking level the same way Claude Code + probe.ts do, then provider body and suppliers
  const effectiveLevel = o.level && (!model || !model.levels.length || model.levels.includes(o.level)) ? o.level : (model?.default_level ?? o.level);
  const lvl = levelBody(effectiveLevel, service, {});
  body = deepMerge(body, lvl, withRoute({ ...p.body }, model));

  let headers: Record<string, string> = mergeHeaders([p.headers]);
  const sticky = effectiveSticky(p, service);
  const effectiveSession = o.session || (sticky?.required ? `qed-agy-${p.id}` : '');
  if (sticky && effectiveSession) {
    body = deepMerge(body, withSession(sticky.body ?? {}, effectiveSession) as Json);
    headers = mergeHeaders([headers, withSession(sticky.headers ?? {}, effectiveSession) as Record<string, string>]);
  }
  for (const f of drop) for (const k of ANTHROPIC_DROP_KEYS[f]) delete body[k];
  body.stream = true;

  const base = p.base_url.replace(/\/+$/, '');
  return { url: `${base}/v1/messages`, body, headers };
}

// ---------- Anthropic upstream SSE / JSON parser → Emit -------------------------------------------------------------

/**
 * Feeds Anthropic Messages SSE events (or a single non-streaming message JSON) into `Emit`, wrapping any upstream
 * Anthropic thinking `signature` in a `qedb1.` carry tagged with `src` so it round-trips safely through Gemini.
 */
export class AnthropicUpstreamParser {
  private readonly blocks = new Map<number, { type: string; signature: string }>();
  private sawStop = false;

  constructor(
    private readonly emit: Emit,
    private readonly src: string,
  ) {}

  get complete(): boolean {
    return this.sawStop;
  }

  /** Processes one parsed JSON payload from an Anthropic SSE event. */
  event(v: unknown): void {
    if (!isObj(v)) return;
    const type = str(v.type);
    if (!type) return;
    if (type === 'ping') return;
    if (type === 'error') {
      const e = isObj(v.error) ? v.error : {};
      const msg = str(e.message) || JSON.stringify(v).slice(0, 300);
      throw new StreamFailure(msg, 500);
    }
    if (type === 'message_start') {
      this.emit('message_start', v);
      return;
    }
    if (type === 'content_block_start') {
      const idx = num(v.index);
      const cb = isObj(v.content_block) ? v.content_block : {};
      const bt = str(cb.type);
      this.blocks.set(idx, { type: bt, signature: str(cb.signature) });
      this.emit('content_block_start', v);
      return;
    }
    if (type === 'content_block_delta') {
      const idx = num(v.index);
      const d = isObj(v.delta) ? v.delta : {};
      if (d.type === 'signature_delta') {
        const b = this.blocks.get(idx);
        if (b) b.signature += str(d.signature);
        return; // emitted wrapped on content_block_stop
      }
      this.emit('content_block_delta', v);
      return;
    }
    if (type === 'content_block_stop') {
      const idx = num(v.index);
      const b = this.blocks.get(idx);
      if (b?.type === 'thinking' && b.signature) {
        const wrapped = b.signature.startsWith('qedb1.') ? b.signature : encodeCarry({ src: this.src, as: b.signature });
        this.emit('content_block_delta', { type: 'content_block_delta', index: idx, delta: { type: 'signature_delta', signature: wrapped } });
      }
      this.blocks.delete(idx);
      this.emit('content_block_stop', v);
      return;
    }
    if (type === 'message_delta') {
      this.emit('message_delta', v);
      return;
    }
    if (type === 'message_stop') {
      this.sawStop = true;
      this.emit('message_stop', v);
    }
  }

  /** Converts a whole non-streaming Anthropic `type: "message"` JSON object into `Emit` events. */
  whole(v: unknown): void {
    if (!isObj(v)) throw new StreamFailure('сервис прислал ответ, который не читается как сообщение Anthropic', 502);
    if (v.type === 'error') {
      const e = isObj(v.error) ? v.error : {};
      throw new StreamFailure(str(e.message) || 'ошибка сервиса', 500);
    }
    const u = isObj(v.usage) ? v.usage : {};
    this.emit('message_start', { type: 'message_start', message: { id: str(v.id), type: 'message', role: 'assistant', model: str(v.model), content: [], usage: u } });
    const content = Array.isArray(v.content) ? v.content.filter(isObj) : [];
    content.forEach((b, index) => {
      if (b.type === 'thinking') {
        this.emit('content_block_start', { type: 'content_block_start', index, content_block: { type: 'thinking', thinking: '', signature: '' } });
        if (typeof b.thinking === 'string' && b.thinking) {
          this.emit('content_block_delta', { type: 'content_block_delta', index, delta: { type: 'thinking_delta', thinking: b.thinking } });
        }
        if (typeof b.signature === 'string' && b.signature) {
          const wrapped = b.signature.startsWith('qedb1.') ? b.signature : encodeCarry({ src: this.src, as: b.signature });
          this.emit('content_block_delta', { type: 'content_block_delta', index, delta: { type: 'signature_delta', signature: wrapped } });
        }
        this.emit('content_block_stop', { type: 'content_block_stop', index });
      } else if (b.type === 'text') {
        this.emit('content_block_start', { type: 'content_block_start', index, content_block: { type: 'text', text: '' } });
        if (typeof b.text === 'string' && b.text) {
          this.emit('content_block_delta', { type: 'content_block_delta', index, delta: { type: 'text_delta', text: b.text } });
        }
        this.emit('content_block_stop', { type: 'content_block_stop', index });
      } else if (b.type === 'tool_use') {
        this.emit('content_block_start', { type: 'content_block_start', index, content_block: { type: 'tool_use', id: str(b.id), name: str(b.name), input: {} } });
        this.emit('content_block_delta', { type: 'content_block_delta', index, delta: { type: 'input_json_delta', partial_json: JSON.stringify(isObj(b.input) ? b.input : {}) } });
        this.emit('content_block_stop', { type: 'content_block_stop', index });
      }
    });
    this.emit('message_delta', { type: 'message_delta', delta: { stop_reason: str(v.stop_reason) || 'end_turn', stop_sequence: null }, usage: u });
    this.sawStop = true;
    this.emit('message_stop', { type: 'message_stop' });
  }
}

// ---------- Anthropic `Emit` → Gemini Developer API SSE / JSON ------------------------------------------------------

function geminiFinishReason(stop: StopReason | string | null): string {
  if (stop === 'max_tokens') return 'MAX_TOKENS';
  if (stop === 'refusal') return 'SAFETY';
  return 'STOP';
}

function geminiUsageMetadata(u: AUsage): Json {
  const prompt = u.input_tokens + u.cache_read_input_tokens + u.cache_creation_input_tokens;
  return {
    promptTokenCount: prompt,
    ...(u.cache_read_input_tokens > 0 ? { cachedContentTokenCount: u.cache_read_input_tokens } : {}),
    candidatesTokenCount: u.output_tokens,
    totalTokenCount: prompt + u.output_tokens,
  };
}

/**
 * Consumes Anthropic SSE events (`Emit`) — produced by `AnthropicUpstreamParser`, `ChatTranslator`, or
 * `ResponsesTranslator` — and emits Gemini Developer API `GenerateContentResponse` chunks (or folds them into a single
 * non-streaming response).
 */
export class GeminiEmitter {
  private readonly open = new Map<number, { type: 'text' | 'thinking' | 'tool_use'; id?: string; name?: string; rawJson: string; sig: string }>();
  private pendingSig: string | null = null;
  private usage: AUsage = { ...ZERO };
  private stopReason: string = 'end_turn';
  private finished = false;
  /** Collected parts for non-streaming `:generateContent`. */
  private readonly collectedParts: Json[] = [];
  error: { type: string; message: string } | null = null;

  constructor(private readonly onChunk: ((chunk: Json) => void) | null) {}

  get ended(): boolean {
    return this.finished;
  }

  private emitPart(part: Json): void {
    if (this.onChunk) {
      this.onChunk({ candidates: [{ content: { role: 'model', parts: [part] } }] });
    } else {
      this.collectedParts.push(part);
    }
  }

  private takePendingSig(): string | undefined {
    const s = this.pendingSig;
    this.pendingSig = null;
    return s ?? undefined;
  }

  readonly emit: Emit = (type, data) => {
    if (this.finished) return;
    if (type === 'message_start') {
      const msg = isObj(data.message) ? data.message : {};
      if (isObj(msg.usage)) this.mergeUsage(msg.usage);
      return;
    }
    if (type === 'content_block_start') {
      const idx = num(data.index);
      const cb = isObj(data.content_block) ? data.content_block : {};
      const bt = str(cb.type);
      if (bt === 'thinking') {
        this.open.set(idx, { type: 'thinking', rawJson: '', sig: str(cb.signature) });
      } else if (bt === 'text') {
        this.open.set(idx, { type: 'text', rawJson: '', sig: '' });
      } else if (bt === 'tool_use') {
        const id = str(cb.id) || `call_${randomBytes(9).toString('hex')}`;
        this.open.set(idx, { type: 'tool_use', id, name: str(cb.name), rawJson: '', sig: '' });
      }
      return;
    }
    if (type === 'content_block_delta') {
      const idx = num(data.index);
      const d = isObj(data.delta) ? data.delta : {};
      const block = this.open.get(idx);
      if (!block) return;
      if (d.type === 'thinking_delta') {
        const text = str(d.thinking);
        if (text) this.emitPart({ text, thought: true });
      } else if (d.type === 'signature_delta') {
        block.sig += str(d.signature);
      } else if (d.type === 'text_delta') {
        const text = str(d.text);
        if (text) {
          const sig = this.takePendingSig();
          this.emitPart({ text, ...(sig ? { thoughtSignature: sig } : {}) });
        }
      } else if (d.type === 'input_json_delta') {
        block.rawJson += str(d.partial_json);
      }
      return;
    }
    if (type === 'content_block_stop') {
      const idx = num(data.index);
      const block = this.open.get(idx);
      this.open.delete(idx);
      if (!block) return;
      if (block.type === 'thinking') {
        // skip empty `{}` display-only carry (`qedb1.e30`) from ResponsesTranslator summary deltas
        if (block.sig && block.sig !== 'qedb1.e30') {
          this.pendingSig = encodeThoughtSig(block.sig);
        }
      } else if (block.type === 'tool_use' && block.name) {
        let args: Json = {};
        const raw = block.rawJson.trim();
        if (raw) {
          try {
            const parsed = JSON.parse(raw) as unknown;
            args = isObj(parsed) ? parsed : { arguments: raw };
          } catch {
            args = { arguments: raw };
          }
        }
        const sig = this.takePendingSig();
        this.emitPart({
          functionCall: { id: block.id, name: block.name, args },
          ...(sig ? { thoughtSignature: sig } : {}),
        });
      }
      return;
    }
    if (type === 'message_delta') {
      const d = isObj(data.delta) ? data.delta : {};
      if (typeof d.stop_reason === 'string' && d.stop_reason) this.stopReason = d.stop_reason;
      if (isObj(data.usage)) this.mergeUsage(data.usage);
      return;
    }
    if (type === 'message_stop') {
      this.finish();
      return;
    }
    if (type === 'error') {
      const e = isObj(data.error) ? data.error : {};
      this.error = { type: str(e.type) || 'api_error', message: str(e.message) || 'ошибка сервиса' };
    }
  };

  private mergeUsage(u: Json): void {
    // Anthropic sends input_tokens in message_start and cumulative output_tokens in message_delta;
    // OpenAI translators send everything in message_delta. Preserve non-zero values cleanly.
    if (typeof u.input_tokens === 'number' && u.input_tokens > 0) this.usage.input_tokens = u.input_tokens;
    if (typeof u.output_tokens === 'number' && u.output_tokens > 0) this.usage.output_tokens = u.output_tokens;
    if (typeof u.cache_read_input_tokens === 'number' && u.cache_read_input_tokens > 0) this.usage.cache_read_input_tokens = u.cache_read_input_tokens;
    if (typeof u.cache_creation_input_tokens === 'number' && u.cache_creation_input_tokens > 0) this.usage.cache_creation_input_tokens = u.cache_creation_input_tokens;
  }

  finish(): void {
    if (this.finished) return;
    this.finished = true;
    const leftoverSig = this.takePendingSig();
    const tailParts: Json[] = leftoverSig ? [{ text: '', thoughtSignature: leftoverSig }] : [];
    if (leftoverSig && !this.onChunk) this.collectedParts.push({ text: '', thoughtSignature: leftoverSig });
    const finalChunk: Json = {
      candidates: [
        {
          ...(tailParts.length ? { content: { role: 'model', parts: tailParts } } : {}),
          finishReason: geminiFinishReason(this.stopReason),
        },
      ],
      usageMetadata: geminiUsageMetadata(this.usage),
    };
    if (this.onChunk) {
      this.onChunk(finalChunk);
    }
  }

  /** Whole `GenerateContentResponse` for non-streaming `:generateContent`. */
  result(): Json {
    if (!this.finished) this.finish();
    return {
      candidates: [
        {
          content: { role: 'model', parts: this.collectedParts },
          finishReason: geminiFinishReason(this.stopReason),
        },
      ],
      usageMetadata: geminiUsageMetadata(this.usage),
    };
  }
}
