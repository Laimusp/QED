/**
 * The Anthropic side of the translator (T-139): what Claude Code sends to `/v1/messages` and the stream it waits for.
 * Shapes checked on Claude Code 2.1.317 against a recording fake (31.10 / 03.11.2026): the request carries `system` as
 * blocks (the first — the billing line `x-anthropic-billing-header: …`), messages of the roles `user`, `assistant` and
 * `system` (reminders between turns), tools `{name, description, input_schema}`, `thinking: {type: "adaptive"}`,
 * `output_config.effort`; the answer's usage may come in `message_delta` only (Claude Code takes the delta's numbers).
 *
 * What a service of the OpenAI formats wants back of its reasoning — DeepSeek's and Qwen's `reasoning_content`, Gemini's
 * `thought_signature`, the Responses' reasoning items with `encrypted_content` — rides in the signature of a thinking
 * block (the carry): Claude Code keeps thinking blocks with their signatures in every later request of the conversation,
 * across turns and `--resume` (checked), so the server keeps nothing. The carry is `qedb1.` + base64url JSON: not an
 * Anthropic signature, so the chat of the board never shows the thinking (D-2026-11-01-T144).
 */
import { randomBytes } from 'node:crypto';
import { THINK_LEVELS, isThinkLevel, type ThinkLevel } from '../../../shared/api.js';

export type Json = Record<string, unknown>;
export const isObj = (v: unknown): v is Json => !!v && typeof v === 'object' && !Array.isArray(v);
const str = (v: unknown): string => (typeof v === 'string' ? v : '');
const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);

export interface Block {
  type: string;
  [k: string]: unknown;
}

export interface AMessage {
  role: 'user' | 'assistant' | 'system';
  content: Block[];
}

export interface ATool {
  name: string;
  description: string;
  schema: Json;
}

/** A request of Claude Code, read: only what the translators use; the rest (`context_management`, `metadata`, betas) has no meaning for another service. */
export interface ARequest {
  model: string;
  /** the system prompt's blocks joined, the billing line dropped */
  system: string;
  messages: AMessage[];
  tools: ATool[];
  /** `auto` / `any` / `none` / `{type:"tool", name}`; null — not set */
  toolChoice: Json | null;
  /** false — the request forbids parallel tool calls */
  parallel: boolean;
  maxTokens: number | null;
  stream: boolean;
  temperature: number | null;
  topP: number | null;
  stop: string[];
  /** the level Claude Code asks: `off` — thinking disabled; an effort; null — none said */
  level: ThinkLevel | null;
  /** the conversation's id: `metadata.user_id.session_id` */
  session: string | null;
}

const BILLING_RE = /^x-anthropic-billing-header:/;

/** The text of `system` (a string or text blocks). */
function systemText(v: unknown): string {
  if (typeof v === 'string') return v;
  if (!Array.isArray(v)) return '';
  return v
    .filter((b): b is Block => isObj(b) && b.type === 'text' && typeof b.text === 'string' && !BILLING_RE.test(b.text as string))
    .map((b) => b.text as string)
    .join('\n\n');
}

function blocksOf(content: unknown): Block[] | null {
  if (typeof content === 'string') return content ? [{ type: 'text', text: content }] : [];
  if (!Array.isArray(content)) return null;
  return content.filter((b): b is Block => isObj(b) && typeof b.type === 'string');
}

/** The body of `POST /v1/messages` read, or the words why it cannot be. */
export function readRequest(v: unknown): ARequest | string {
  if (!isObj(v)) return 'тело запроса — не объект JSON';
  if (typeof v.model !== 'string' || !v.model) return 'в запросе нет модели';
  if (!Array.isArray(v.messages)) return 'в запросе нет сообщений';
  const messages: AMessage[] = [];
  for (const m of v.messages) {
    if (!isObj(m) || (m.role !== 'user' && m.role !== 'assistant' && m.role !== 'system')) return 'сообщение без роли user, assistant или system';
    const content = blocksOf(m.content);
    if (!content) return 'содержимое сообщения — не строка и не список блоков';
    messages.push({ role: m.role, content });
  }
  const tools: ATool[] = [];
  if (Array.isArray(v.tools)) {
    for (const t of v.tools) {
      // server tools of Anthropic (web search, code execution) have a type and no schema: no other service runs them
      if (!isObj(t) || typeof t.name !== 'string' || !isObj(t.input_schema)) continue;
      if (t.type !== undefined && t.type !== 'custom') continue;
      tools.push({ name: t.name, description: str(t.description), schema: t.input_schema });
    }
  }
  const tc = isObj(v.tool_choice) ? v.tool_choice : null;
  const thinking = isObj(v.thinking) ? v.thinking : null;
  const effort = isObj(v.output_config) ? v.output_config.effort : undefined;
  const level: ThinkLevel | null = thinking?.type === 'disabled' ? 'off' : isThinkLevel(effort) ? effort : null;
  let session: string | null = null;
  if (isObj(v.metadata) && typeof v.metadata.user_id === 'string') {
    try {
      const u = JSON.parse(v.metadata.user_id) as unknown;
      if (isObj(u) && typeof u.session_id === 'string' && u.session_id) session = u.session_id;
    } catch {
      session = null;
    }
  }
  return {
    model: v.model,
    system: systemText(v.system),
    messages,
    tools,
    toolChoice: tc,
    parallel: tc?.disable_parallel_tool_use !== true,
    maxTokens: typeof v.max_tokens === 'number' && v.max_tokens > 0 ? Math.floor(v.max_tokens) : null,
    stream: v.stream === true,
    temperature: typeof v.temperature === 'number' ? v.temperature : null,
    topP: typeof v.top_p === 'number' ? v.top_p : null,
    stop: Array.isArray(v.stop_sequences) ? v.stop_sequences.filter((s): s is string => typeof s === 'string' && s.length > 0) : [],
    level,
    session,
  };
}

// ---------- the content of the messages, for the translators --------------------------------------------------------

/** A part of a user's message: text, a picture or a file, pictures and files as `data:` or http(s) addresses. */
export type UserPart = { kind: 'text'; text: string } | { kind: 'image'; url: string } | { kind: 'file'; name: string; url: string };

/** A part of a message that is not text: a picture or a file. */
export type MediaPart = Exclude<UserPart, { kind: 'text' }>;

export interface ToolResult {
  id: string;
  text: string;
  /** pictures and files of the result (`Read` of a PDF): OpenAI's tool messages take text only — they go after it as a user's message */
  media: MediaPart[];
}

function sourceUrl(src: unknown): string | null {
  if (!isObj(src)) return null;
  if (src.type === 'base64' && typeof src.data === 'string') return `data:${str(src.media_type) || 'application/octet-stream'};base64,${src.data}`;
  if (src.type === 'url' && typeof src.url === 'string') return src.url;
  return null;
}

function partsOf(b: Block, out: UserPart[]): void {
  if (b.type === 'text') {
    if (typeof b.text === 'string' && b.text) out.push({ kind: 'text', text: b.text });
  } else if (b.type === 'image') {
    const url = sourceUrl(b.source);
    if (url) out.push({ kind: 'image', url });
  } else if (b.type === 'document') {
    const src = isObj(b.source) ? b.source : null;
    const title = str(b.title);
    if (src?.type === 'text' && typeof src.data === 'string') out.push({ kind: 'text', text: title ? `${title}\n\n${src.data}` : src.data });
    else if (src?.type === 'content' && Array.isArray(src.content)) {
      for (const x of src.content) if (isObj(x) && typeof x.type === 'string') partsOf(x as Block, out);
    } else {
      const url = sourceUrl(src);
      if (url) out.push({ kind: 'file', name: title || 'document.pdf', url });
    }
  }
}

/** A user's message: its tool results (in order) and the rest of its parts. */
export function userContent(blocks: readonly Block[]): { results: ToolResult[]; parts: UserPart[] } {
  const results: ToolResult[] = [];
  const parts: UserPart[] = [];
  for (const b of blocks) {
    if (b.type === 'tool_result') {
      const texts: string[] = [];
      const media: MediaPart[] = [];
      const c = b.content;
      if (typeof c === 'string') texts.push(c);
      else if (Array.isArray(c))
        for (const x of c) {
          if (!isObj(x)) continue;
          const sub: UserPart[] = [];
          partsOf(x as Block, sub);
          for (const p of sub) {
            if (p.kind === 'text') texts.push(p.text);
            else media.push(p);
          }
        }
      results.push({ id: str(b.tool_use_id), text: texts.join('\n'), media });
    } else partsOf(b, parts);
  }
  return { results, parts };
}

/** The text of a message of any role: its text blocks joined. */
export function plainText(blocks: readonly Block[]): string {
  return blocks
    .filter((b) => b.type === 'text' && typeof b.text === 'string' && b.text)
    .map((b) => b.text as string)
    .join('\n\n');
}

// ---------- the carry: what a service wants back of its reasoning ----------------------------------------------------

export const CARRY_PREFIX = 'qedb1.';

export interface Carry {
  /**
   * the provider and the model it came from (`carrySource`): it goes back to them only — another service would refuse
   * what it cannot read (an encrypted item of another key, a signature of another model)
   */
  src?: string;
  /** Chat: the thinking block's text came in this field of the answer (`reasoning_content`, `reasoning`) and goes back in it */
  rf?: string;
  /**
   * Responses: the reasoning items as the service gave them, each with what came after it: a call's id, `#text<n>` — the
   * n-th text of the message, `#end` — nothing (absent in older carries: first)
   */
  ri?: { item: Json; before?: string }[];
  /** Gemini: the thought signatures of the tool calls by the call's id; '' — of the message itself */
  ts?: Record<string, string>;
  /** Anthropic upstream (T-303 Antigravity bridge): original thinking block signature */
  as?: string;
}

export const encodeCarry = (c: Carry): string => CARRY_PREFIX + Buffer.from(JSON.stringify(c), 'utf8').toString('base64url');

/**
 * The carry of a thinking block's signature; null — not ours (an Anthropic signature, a block of another model) or,
 * with `src`, written for another provider or model.
 */
export function decodeCarry(sig: unknown, src?: string): Carry | null {
  if (typeof sig !== 'string' || !sig.startsWith(CARRY_PREFIX)) return null;
  try {
    const v = JSON.parse(Buffer.from(sig.slice(CARRY_PREFIX.length), 'base64url').toString('utf8')) as unknown;
    if (!isObj(v)) return null;
    if (src !== undefined && v.src !== src) return null;
    return v as Carry;
  } catch {
    return null;
  }
}

/** The source a carry names: the provider and the model. */
export const carrySource = (provider: string, model: string): string => `${provider}/${model}`;

/** The tool call of an assistant's message as the services take it: the arguments as a JSON string. */
export interface Call {
  id: string;
  name: string;
  args: string;
}

export const callOf = (b: Block): Call => ({ id: str(b.id), name: str(b.name), args: JSON.stringify(isObj(b.input) ? b.input : {}) });

/** An assistant's message for the Chat format: its text, calls, reasoning text and Gemini's signatures. */
export interface AssistantParts {
  text: string;
  calls: Call[];
  /** the reasoning text to send back and its field; null — none of ours */
  reasoning: { field: string; text: string } | null;
  signatures: Record<string, string>;
}

/** `src` — the provider and model of the request (`carrySource`): carries of others are left out. */
export function assistantParts(blocks: readonly Block[], src?: string): AssistantParts {
  const calls: Call[] = [];
  const reasoning: string[] = [];
  let field: string | null = null;
  const signatures: Record<string, string> = {};
  for (const b of blocks) {
    if (b.type === 'tool_use') calls.push(callOf(b));
    else if (b.type === 'thinking') {
      const c = decodeCarry(b.signature, src);
      if (!c) continue;
      if (c.rf && typeof b.thinking === 'string') {
        field = c.rf;
        if (b.thinking) reasoning.push(b.thinking);
      }
      if (isObj(c.ts)) for (const [k, v] of Object.entries(c.ts)) if (typeof v === 'string') signatures[k] = v;
    }
  }
  return { text: plainText(blocks), calls, reasoning: field && reasoning.length ? { field, text: reasoning.join('\n\n') } : null, signatures };
}

// ---------- the level of thinking ----------------------------------------------------------------------------------

/**
 * The reasoning effort to send for the level Claude Code asked (`off` → `none`), kept to the model's own levels: a
 * level the model lacks → the deepest of its levels not deeper, else its shallowest; `off` it lacks → none sent (its
 * default). `levels` null — the model is not in the settings: the level as asked; [] — none known: nothing sent.
 */
export function effortFor(level: ThinkLevel | null, levels: readonly ThinkLevel[] | null): string | null {
  if (!level) return null;
  const word = (l: ThinkLevel) => (l === 'off' ? 'none' : l);
  if (levels === null) return word(level);
  if (levels.includes(level)) return word(level);
  if (level === 'off') return null;
  const at = THINK_LEVELS.indexOf(level);
  const own = THINK_LEVELS.filter((l) => l !== 'off' && levels.includes(l));
  if (!own.length) return null;
  const below = own.filter((l) => THINK_LEVELS.indexOf(l) <= at);
  return below.length ? below[below.length - 1] : own[0];
}

// ---------- the stream Claude Code reads ----------------------------------------------------------------------------

export type StopReason = 'end_turn' | 'max_tokens' | 'tool_use' | 'stop_sequence' | 'refusal';

export interface AUsage {
  /** input not read from the cache and not written to it */
  input_tokens: number;
  output_tokens: number;
  cache_read_input_tokens: number;
  cache_creation_input_tokens: number;
}

/** Usage of the OpenAI formats → Anthropic's: there the input counts the cache in, here it does not. */
export function usageOf(o: { prompt: unknown; completion: unknown; cached: unknown; written?: unknown }): AUsage {
  const read = num(o.cached);
  const written = num(o.written);
  return {
    input_tokens: Math.max(0, num(o.prompt) - read - written),
    output_tokens: num(o.completion),
    cache_read_input_tokens: read,
    cache_creation_input_tokens: written,
  };
}

export type Emit = (type: string, data: Json) => void;

/** The Anthropic error type of an HTTP status. */
export function errorType(status: number): string {
  if (status === 413) return 'request_too_large';
  if (status === 400 || status === 422) return 'invalid_request_error';
  if (status === 401) return 'authentication_error';
  if (status === 403) return 'permission_error';
  if (status === 404) return 'not_found_error';
  if (status === 429) return 'rate_limit_error';
  if (status === 503 || status === 529) return 'overloaded_error';
  return 'api_error';
}

/**
 * The events of one answer, in Anthropic's order: `message_start`, blocks one at a time (start, deltas, stop — a
 * thinking block's signature last), `message_delta` with the stop and the usage, `message_stop`.
 */
export class AnthropicStream {
  readonly id = `msg_qed_${randomBytes(12).toString('hex')}`;
  private index = -1;
  private open: { kind: 'text' | 'thinking'; signature: string } | null = null;
  private started = false;
  private done = false;
  /** a block was sent: a failure then can no longer be a plain HTTP error */
  blocks = 0;

  constructor(
    private readonly emit: Emit,
    private readonly model: string,
  ) {}

  get ended(): boolean {
    return this.done;
  }

  start(): void {
    if (this.started) return;
    this.started = true;
    this.emit('message_start', {
      type: 'message_start',
      message: { id: this.id, type: 'message', role: 'assistant', model: this.model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 0, output_tokens: 0 } },
    });
  }

  private begin(block: Json): void {
    this.start();
    this.index++;
    this.blocks++;
    this.emit('content_block_start', { type: 'content_block_start', index: this.index, content_block: block });
  }

  private delta(d: Json): void {
    this.emit('content_block_delta', { type: 'content_block_delta', index: this.index, delta: d });
  }

  /** Reasoning text; `signature` — the carry of its block (given when the block opens). */
  thinking(text: string, signature: string): void {
    if (!text || this.done) return;
    if (this.open?.kind !== 'thinking' || this.open.signature !== signature) {
      this.close();
      this.begin({ type: 'thinking', thinking: '', signature: '' });
      this.open = { kind: 'thinking', signature };
    }
    this.delta({ type: 'thinking_delta', thinking: text });
  }

  text(t: string): void {
    if (!t || this.done) return;
    if (this.open?.kind !== 'text') {
      this.close();
      this.begin({ type: 'text', text: '' });
      this.open = { kind: 'text', signature: '' };
    }
    this.delta({ type: 'text_delta', text: t });
  }

  /** A whole tool call: `args` — its arguments as JSON text. */
  tool(c: Call): void {
    if (this.done) return;
    this.close();
    this.begin({ type: 'tool_use', id: c.id, name: c.name, input: {} });
    if (c.args) this.delta({ type: 'input_json_delta', partial_json: c.args });
    this.emit('content_block_stop', { type: 'content_block_stop', index: this.index });
  }

  /** An empty thinking block that only carries `signature`. */
  carry(signature: string): void {
    if (this.done) return;
    this.close();
    this.begin({ type: 'thinking', thinking: '', signature: '' });
    this.open = { kind: 'thinking', signature };
    this.close();
  }

  close(): void {
    if (!this.open) return;
    if (this.open.kind === 'thinking') this.delta({ type: 'signature_delta', signature: this.open.signature });
    this.emit('content_block_stop', { type: 'content_block_stop', index: this.index });
    this.open = null;
  }

  finish(stop: StopReason, usage: AUsage): void {
    if (this.done) return;
    this.start();
    this.close();
    this.emit('message_delta', { type: 'message_delta', delta: { stop_reason: stop, stop_sequence: null }, usage });
    this.emit('message_stop', { type: 'message_stop' });
    this.done = true;
  }

  /** The answer broke off midway: Claude Code shows the words and may ask again. */
  fail(status: number, message: string): void {
    if (this.done) return;
    this.close();
    this.emit('error', { type: 'error', error: { type: errorType(status), message } });
    this.done = true;
  }
}

/** The events of a stream folded into one message: the answer to a request without `stream`. */
export class MessageCollector {
  private message: Json | null = null;
  private readonly content: Json[] = [];
  private readonly json = new Map<number, string>();
  error: { type: string; message: string } | null = null;

  readonly emit: Emit = (type, data) => {
    if (type === 'message_start' && isObj(data.message)) this.message = { ...data.message };
    else if (type === 'content_block_start' && isObj(data.content_block)) this.content[num(data.index)] = { ...data.content_block };
    else if (type === 'content_block_delta' && isObj(data.delta)) {
      const i = num(data.index);
      const b = this.content[i];
      const d = data.delta;
      if (!b) return;
      if (d.type === 'text_delta') b.text = str(b.text) + str(d.text);
      else if (d.type === 'thinking_delta') b.thinking = str(b.thinking) + str(d.thinking);
      else if (d.type === 'signature_delta') b.signature = str(d.signature);
      else if (d.type === 'input_json_delta') this.json.set(i, (this.json.get(i) ?? '') + str(d.partial_json));
    } else if (type === 'content_block_stop') {
      const i = num(data.index);
      const b = this.content[i];
      if (b?.type === 'tool_use') {
        try {
          b.input = JSON.parse(this.json.get(i) || '{}') as unknown;
        } catch {
          b.input = {};
        }
      }
    } else if (type === 'message_delta' && this.message) {
      const d = isObj(data.delta) ? data.delta : {};
      this.message.stop_reason = d.stop_reason ?? null;
      this.message.stop_sequence = d.stop_sequence ?? null;
      if (isObj(data.usage)) this.message.usage = data.usage;
    } else if (type === 'error' && isObj(data.error)) this.error = { type: str(data.error.type), message: str(data.error.message) };
  };

  result(): Json {
    return { ...(this.message ?? {}), content: this.content.filter(Boolean) };
  }
}

/** The words of a refusal of a service: its `error.message` (OpenAI, Gemini's list), `message`, `detail` (Mistral), else the text. */
export function upstreamWords(json: unknown, text: string): string {
  const one = Array.isArray(json) ? json[0] : json;
  if (isObj(one)) {
    const e = one.error;
    if (typeof e === 'string' && e) return e;
    if (isObj(e) && typeof e.message === 'string' && e.message) return e.message;
    if (typeof one.message === 'string' && one.message) return one.message;
    if (typeof one.detail === 'string' && one.detail) return one.detail;
    if (Array.isArray(one.detail)) return JSON.stringify(one.detail).slice(0, 500);
  }
  return text.trim().slice(0, 500);
}

/** Words of a service with the key it was sent cut out: some services repeat the key in a refusal. */
export function withoutKey(words: string, key: string): string {
  if (key.length < 8) return words;
  return words.split(key).join(`…${key.slice(-4)}`);
}

/** A picture or a file counts this many tokens in the estimate, whatever its base64 length. */
const MEDIA_TOKENS = 1600;

/**
 * The estimate of `count_tokens`: ~4 characters a token of the text, the system prompt and the tools; a picture or a
 * file — `MEDIA_TOKENS`, not its base64.
 */
export function estimateTokens(body: Json): number {
  let media = 0;
  const text = JSON.stringify([body.system ?? '', body.messages ?? [], body.tools ?? []], (_k, v: unknown) => {
    if (isObj(v) && (v.type === 'image' || v.type === 'document') && isObj(v.source) && v.source.type !== 'text' && v.source.type !== 'content') {
      media++;
      return null;
    }
    return v;
  });
  return Math.ceil(text.length / 4) + media * MEDIA_TOKENS;
}

/** A refusal for a prompt longer than the model's window: Claude Code compacts the conversation on «prompt is too long». */
export const TOO_LONG_RE = /context.{0,20}(length|window)|maximum context|too many tokens|input.{0,20}too long|exceeds the (context|token)|prompt is too long/i;
