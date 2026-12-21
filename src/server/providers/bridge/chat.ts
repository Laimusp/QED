/**
 * Anthropic Messages ↔ OpenAI Chat Completions (T-139): the request of Claude Code as `POST …/chat/completions` with
 * `stream: true`, and the chunks of the answer as Anthropic's events.
 *
 * Request: the system prompt — the first `system` message; a `system` message of the conversation (Claude Code's
 * reminders) — text of the user's message next to it (Mistral refuses a `system` message last); tool results — `tool`
 * messages right after the assistant's calls, their pictures — a user's message after them; the assistant's thinking —
 * back in the field it came in (`reasoning_content` of DeepSeek, Qwen, Kimi), Gemini's thought signatures — on its calls
 * (`extra_content.google.thought_signature`; none kept — the documented stand-in that skips the check).
 * Answer: reasoning text streams as a thinking block, text as a text block; tool calls are gathered and sent whole at
 * the end, each one block (their pieces may come interleaved by `index`, an Anthropic block cannot reopen).
 */
import { randomBytes } from 'node:crypto';
import {
  AnthropicStream,
  assistantParts,
  encodeCarry,
  type MediaPart,
  isObj,
  plainText,
  userContent,
  usageOf,
  type ARequest,
  type AUsage,
  type Call,
  type Json,
  type StopReason,
  type UserPart,
} from './anthropic.js';
import { geminiSchema, noParams, plainSchema } from './schema.js';

/** How a service of the Chat format differs from OpenAI's own. */
export interface ChatDialect {
  /** Gemini: the schema subset, thought signatures on the calls */
  gemini: boolean;
  /** the field of the answer's length: most take `max_tokens`, OpenAI's reasoning models only `max_completion_tokens` */
  maxField: 'max_tokens' | 'max_completion_tokens';
  /** Mistral: a tool call's id is 9 letters and digits */
  shortIds: boolean;
}

/** Fields the service refused before (`server.ts` learns them from its 400): left out of the next requests. */
export type DropField = 'temperature' | 'top_p' | 'reasoning' | 'reasoning_back' | 'stream_options' | 'parallel' | 'stop' | 'include' | 'max_tokens';
export type Dropped = ReadonlySet<DropField>;

/** Gemini's documented stand-in for a signature not kept (a conversation begun on another model): the check is skipped. */
export const GEMINI_SKIP_SIGNATURE = 'skip_thought_signature_validator';

const SHORT_ID_RE = /^[a-zA-Z0-9]{9}$/;

/** A tool call's id as Mistral takes it: its own as is, any other — 9 letters and digits from its hash, the same each time. */
export function shortId(id: string): string {
  if (SHORT_ID_RE.test(id)) return id;
  let h = 0xcbf29ce484222325n;
  for (let i = 0; i < id.length; i++) {
    h ^= BigInt(id.charCodeAt(i));
    h = (h * 0x100000001b3n) & 0xffffffffffffffffn;
  }
  return h.toString(36).padStart(9, '0').slice(-9);
}

function chatParts(parts: readonly UserPart[]): string | Json[] {
  if (parts.every((p) => p.kind === 'text')) return parts.map((p) => (p.kind === 'text' ? p.text : '')).join('\n\n');
  return parts.map((p) => {
    if (p.kind === 'text') return { type: 'text', text: p.text };
    if (p.kind === 'image') return { type: 'image_url', image_url: { url: p.url } };
    return p.url.startsWith('data:') ? { type: 'file', file: { filename: p.name, file_data: p.url } } : { type: 'text', text: `${p.name}: ${p.url}` };
  });
}

/** Text added to the last user's message, or a new one. */
function addUser(out: Json[], content: string | Json[]): void {
  const last = out[out.length - 1];
  if (last?.role === 'user') {
    const a = typeof last.content === 'string' ? [{ type: 'text', text: last.content }] : (last.content as Json[]);
    const b = typeof content === 'string' ? [{ type: 'text', text: content }] : content;
    const both = [...a, ...b];
    last.content = both.every((p) => p.type === 'text') ? both.map((p) => p.text as string).join('\n\n') : both;
    return;
  }
  out.push({ role: 'user', content });
}

/**
 * `back` false — the reasoning text is not sent back (a service that refuses `reasoning_content` in its input); `src` —
 * the provider and model (`carrySource`): only their own carries go back.
 */
export function chatMessages(r: ARequest, d: ChatDialect, back = true, src?: string): Json[] {
  const out: Json[] = [];
  const id = (x: string) => (d.shortIds ? shortId(x) : x);
  if (r.system) out.push({ role: 'system', content: r.system });
  for (const m of r.messages) {
    if (m.role === 'system') {
      const text = plainText(m.content);
      if (!text) continue;
      const last = out[out.length - 1];
      if (last?.role === 'system' && typeof last.content === 'string') last.content = `${last.content}\n\n${text}`;
      else addUser(out, text);
    } else if (m.role === 'user') {
      const { results, parts } = userContent(m.content);
      const media: MediaPart[] = [];
      for (const res of results) {
        out.push({ role: 'tool', tool_call_id: id(res.id), content: res.text || '(empty)' });
        media.push(...res.media);
      }
      const all: UserPart[] = [...media, ...parts];
      if (all.length) addUser(out, chatParts(all));
    } else {
      const a = assistantParts(m.content, src);
      if (!a.text && !a.calls.length) continue;
      const msg: Json = { role: 'assistant', content: a.text || (a.calls.length ? null : '') };
      if (a.calls.length)
        msg.tool_calls = a.calls.map((c, i) => {
          const tc: Json = { id: id(c.id), type: 'function', function: { name: c.name, arguments: c.args } };
          if (d.gemini) {
            const sig = a.signatures[c.id] ?? (i === 0 ? GEMINI_SKIP_SIGNATURE : undefined);
            if (sig) tc.extra_content = { google: { thought_signature: sig } };
          }
          return tc;
        });
      if (a.reasoning && back) msg[a.reasoning.field] = a.reasoning.text;
      if (d.gemini && a.signatures['']) msg.extra_content = { google: { thought_signature: a.signatures[''] } };
      out.push(msg);
    }
  }
  return out;
}

function chatTools(r: ARequest, d: ChatDialect): Json[] {
  return r.tools.map((t) => {
    const params = d.gemini ? geminiSchema(t.schema) : plainSchema(t.schema);
    const fn: Json = { name: t.name };
    if (t.description) fn.description = t.description;
    if (!(d.gemini && noParams(params))) fn.parameters = params;
    return { type: 'function', function: fn };
  });
}

function chatToolChoice(tc: Json | null): unknown {
  if (!tc) return undefined;
  if (tc.type === 'auto') return 'auto';
  if (tc.type === 'any') return 'required';
  if (tc.type === 'none') return 'none';
  if (tc.type === 'tool' && typeof tc.name === 'string') return { type: 'function', function: { name: tc.name } };
  return undefined;
}

/** The body of `POST …/chat/completions` for the request; `effort` — the reasoning effort to send (null — none). */
export function chatBody(r: ARequest, o: { effort: string | null; dialect: ChatDialect; drop: Dropped; src?: string }): Json {
  const b: Json = { model: r.model, messages: chatMessages(r, o.dialect, !o.drop.has('reasoning_back'), o.src), stream: true };
  if (!o.drop.has('stream_options')) b.stream_options = { include_usage: true };
  if (r.maxTokens && !o.drop.has('max_tokens')) b[o.dialect.maxField] = r.maxTokens;
  if (r.tools.length) {
    b.tools = chatTools(r, o.dialect);
    const choice = chatToolChoice(r.toolChoice);
    if (choice !== undefined) b.tool_choice = choice;
    if (!r.parallel && !o.drop.has('parallel')) b.parallel_tool_calls = false;
  }
  if (r.temperature !== null && !o.drop.has('temperature')) b.temperature = r.temperature;
  if (r.topP !== null && !o.drop.has('top_p')) b.top_p = r.topP;
  if (r.stop.length && !o.drop.has('stop')) b.stop = r.stop.slice(0, 4);
  if (o.effort && !o.drop.has('reasoning')) b.reasoning_effort = o.effort;
  return b;
}

/** Usage of a Chat answer: the cache in `prompt_tokens_details.cached_tokens` (DeepSeek: `prompt_cache_hit_tokens`). */
export function chatUsage(u: Json): AUsage {
  const det = isObj(u.prompt_tokens_details) ? u.prompt_tokens_details : {};
  return usageOf({
    prompt: u.prompt_tokens,
    completion: u.completion_tokens,
    cached: det.cached_tokens ?? u.prompt_cache_hit_tokens ?? u.cached_tokens,
    written: det.cache_write_tokens ?? det.cache_creation_tokens,
  });
}

function stopOf(finish: string | null): StopReason {
  if (finish === 'length') return 'max_tokens';
  if (finish === 'tool_calls' || finish === 'function_call') return 'tool_use';
  if (finish === 'content_filter') return 'refusal';
  return 'end_turn';
}

/** Arguments the model wrote as Claude Code reads them: a JSON object; anything else — wrapped, so the tool says what is wrong. */
export function callArgs(raw: string): string {
  const s = raw.trim();
  if (!s) return '{}';
  try {
    const v = JSON.parse(s) as unknown;
    if (isObj(v)) return s;
  } catch {
    // below
  }
  return JSON.stringify({ arguments: raw });
}

export const ZERO: AUsage = { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };

/** The service broke off inside its stream (`{"error": …}` as a chunk). */
export class StreamFailure extends Error {
  constructor(
    message: string,
    readonly status = 500,
  ) {
    super(message);
    this.name = 'StreamFailure';
  }
}

interface PendingCall extends Call {
  sig?: string;
}

/** The chunks of a Chat stream (or one whole answer) → Anthropic's events on `out`. */
export class ChatTranslator {
  private readonly calls = new Map<number, PendingCall>();
  private readonly order: number[] = [];
  private readonly byId = new Map<string, number>();
  private last = -1;
  private messageSig = '';
  private finishReason: string | null = null;
  private usage: AUsage | null = null;
  private refused = false;
  private sawDone = false;

  /** `src` — the provider and model (`carrySource`), named in the carries this answer writes */
  constructor(
    private readonly out: AnthropicStream,
    private readonly src?: string,
  ) {}

  /** `data: [DONE]` came: the stream ended by the protocol. */
  done(): void {
    this.sawDone = true;
  }

  /** The answer ended by the protocol (its finish reason or `[DONE]`), not by a body cut short. */
  get complete(): boolean {
    return this.finishReason !== null || this.sawDone;
  }

  chunk(c: unknown): void {
    if (!isObj(c)) return;
    if (c.error !== undefined && c.error !== null) {
      const e = c.error;
      const words = typeof e === 'string' ? e : isObj(e) && typeof e.message === 'string' ? e.message : JSON.stringify(e).slice(0, 300);
      const code = isObj(e) && typeof e.code === 'number' ? e.code : 500;
      throw new StreamFailure(words, code >= 400 && code < 600 ? code : 500);
    }
    this.out.start();
    if (isObj(c.usage)) this.usage = chatUsage(c.usage);
    const choices = Array.isArray(c.choices) ? c.choices : [];
    const choice = choices.find((x) => isObj(x) && (x.index ?? 0) === 0);
    if (!isObj(choice)) return;
    // a whole answer (`message`, the service ignored `stream`): each of its calls is one whole call, by its place
    const whole = !isObj(choice.delta) && isObj(choice.message);
    const d = isObj(choice.delta) ? choice.delta : isObj(choice.message) ? choice.message : null;
    if (d) this.delta(d, whole);
    if (typeof choice.finish_reason === 'string' && choice.finish_reason) this.finishReason = choice.finish_reason;
  }

  private delta(d: Json, whole: boolean): void {
    for (const f of ['reasoning_content', 'reasoning']) {
      if (typeof d[f] === 'string' && d[f]) {
        this.out.thinking(d[f] as string, encodeCarry({ src: this.src, rf: f }));
        break;
      }
    }
    // OpenAI's refusal of a request: its words as text, the end — a refusal
    if (typeof d.refusal === 'string' && d.refusal) {
      this.refused = true;
      this.out.text(d.refusal);
    }
    if (typeof d.content === 'string') this.out.text(d.content);
    else if (Array.isArray(d.content)) {
      // Mistral's reasoning models: content as chunks, the thinking among them — shown, never sent back
      for (const p of d.content) {
        if (!isObj(p)) continue;
        if (p.type === 'text' && typeof p.text === 'string') this.out.text(p.text);
        else if (p.type === 'thinking' && Array.isArray(p.thinking))
          for (const t of p.thinking) if (isObj(t) && typeof t.text === 'string') this.out.thinking(t.text, encodeCarry({}));
      }
    }
    if (Array.isArray(d.tool_calls)) {
      const from = this.order.length ? Math.max(...this.order) + 1 : 0;
      d.tool_calls.forEach((tc, i) => this.toolDelta(whole && isObj(tc) ? { ...tc, index: from + i } : tc));
    } else if (isObj(d.function_call)) this.toolDelta({ index: 0, function: d.function_call });
    const sig = googleSig(d);
    if (sig) this.messageSig = sig;
  }

  private toolDelta(tc: unknown): void {
    if (!isObj(tc)) return;
    const tid = typeof tc.id === 'string' && tc.id ? tc.id : null;
    let idx: number;
    const named = isObj(tc.function) && typeof tc.function.name === 'string' && tc.function.name !== '';
    if (typeof tc.index === 'number') idx = tc.index;
    // the same id again with a name of its own: another call (Gemini may give parallel calls one id), not a piece
    else if (tid && this.byId.has(tid) && !(named && this.calls.get(this.byId.get(tid)!)?.name)) idx = this.byId.get(tid)!;
    else if (tid || this.last < 0) idx = this.order.length ? Math.max(...this.order) + 1 : 0;
    else idx = this.last;
    let call = this.calls.get(idx);
    if (!call) {
      call = { id: '', name: '', args: '' };
      this.calls.set(idx, call);
      this.order.push(idx);
    }
    this.last = idx;
    if (tid && !call.id) {
      call.id = tid;
      this.byId.set(tid, idx);
    }
    const f = isObj(tc.function) ? tc.function : {};
    if (typeof f.name === 'string' && f.name && !call.name) call.name = f.name;
    if (typeof f.arguments === 'string') call.args += f.arguments;
    else if (isObj(f.arguments)) call.args += JSON.stringify(f.arguments);
    const sig = googleSig(tc);
    if (sig) call.sig = sig;
  }

  /** The stream ended: the calls whole, the signatures' carry, the stop and the usage. */
  end(): void {
    const seen = new Set<string>();
    const signatures: Record<string, string> = {};
    let calls = 0;
    for (const i of this.order) {
      const c = this.calls.get(i)!;
      if (!c.name) continue;
      // an id missing or repeated (Gemini may give each call the same one): a new one, the answer stays readable
      const id = c.id && !seen.has(c.id) ? c.id : `call_${randomBytes(9).toString('hex')}`;
      seen.add(id);
      this.out.tool({ id, name: c.name, args: callArgs(c.args) });
      if (c.sig) signatures[id] = c.sig;
      calls++;
    }
    if (this.messageSig) signatures[''] = this.messageSig;
    if (Object.keys(signatures).length) this.out.carry(encodeCarry({ src: this.src, ts: signatures }));
    // cut at the length, a call's arguments are cut too: Claude Code is told the answer ran out, not to run it
    const stop = calls && this.finishReason !== 'length' ? 'tool_use' : this.refused && !calls ? 'refusal' : stopOf(this.finishReason);
    this.out.finish(stop, this.usage ?? ZERO);
  }
}

function googleSig(o: Json): string | null {
  const ec = isObj(o.extra_content) ? o.extra_content : null;
  const g = ec && isObj(ec.google) ? ec.google : null;
  return g && typeof g.thought_signature === 'string' && g.thought_signature ? g.thought_signature : null;
}
