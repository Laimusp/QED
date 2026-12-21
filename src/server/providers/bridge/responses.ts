/**
 * Anthropic Messages ↔ OpenAI Responses (T-139): the request of Claude Code as `POST …/responses` with `stream: true`,
 * `store: false` (the service keeps nothing; the conversation comes whole each time, as Claude Code sends it) and
 * `include: ["reasoning.encrypted_content"]` — the reasoning items come back encrypted, ride in the carry of a thinking
 * block and go back in the next request, each right before the call it came before (Claude Code puts the thinking
 * blocks of a message first, checked on 2.1.317 — the order is in the carry, not in the blocks).
 * No reasoning summary is asked: OpenAI gives it only to a verified organization (a 400 otherwise), and the board does
 * not show the reasoning of other models anyway (D-2026-11-01-T144); a service that streams its reasoning text anyway
 * (`response.reasoning_text.delta`) is shown in the terminal and never sent back.
 */
import { randomBytes } from 'node:crypto';
import {
  AnthropicStream,
  callOf,
  decodeCarry,
  encodeCarry,
  isObj,
  plainText,
  userContent,
  usageOf,
  type ARequest,
  type AUsage,
  type Block,
  type Json,
  type MediaPart,
  type UserPart,
} from './anthropic.js';
import { callArgs, StreamFailure, ZERO, type Dropped } from './chat.js';
import { plainSchema } from './schema.js';

function inputParts(parts: readonly UserPart[]): Json[] {
  return parts.map((p) => {
    if (p.kind === 'text') return { type: 'input_text', text: p.text };
    if (p.kind === 'image') return { type: 'input_image', image_url: p.url };
    return p.url.startsWith('data:') ? { type: 'input_file', filename: p.name, file_data: p.url } : { type: 'input_text', text: `${p.name}: ${p.url}` };
  });
}

/**
 * An assistant's message as items: the reasoning items of its carries (only those of `src`), each in its place — before
 * its call, before the n-th text (`#text<n>`), at the end (`#end`); one whose place is gone goes first.
 */
function assistantItems(blocks: readonly Block[], src?: string): Json[] {
  const reasoning: { item: Json; before?: string }[] = [];
  for (const b of blocks) {
    if (b.type !== 'thinking') continue;
    const c = decodeCarry(b.signature, src);
    if (c && Array.isArray(c.ri)) for (const r of c.ri) if (isObj(r) && isObj(r.item)) reasoning.push({ item: r.item, before: typeof r.before === 'string' ? r.before : undefined });
  }
  const calls = blocks.filter((b) => b.type === 'tool_use').map((b) => callOf(b).id);
  let texts = 0;
  let run = false;
  for (const b of blocks) {
    const isText = b.type === 'text' && typeof b.text === 'string' && b.text !== '';
    if (isText && !run) texts++;
    if (isText) run = true;
    else if (b.type === 'tool_use') run = false;
  }
  const places = new Set([...calls, ...Array.from({ length: texts }, (_v, i) => `#text${i}`), '#end']);
  const at = (place: string) => reasoning.filter((r) => r.before === place).map((r) => r.item);
  const out: Json[] = reasoning.filter((r) => !r.before || !places.has(r.before)).map((r) => r.item);
  let text: string[] = [];
  let n = 0;
  const flush = () => {
    const t = text.join('\n\n');
    if (t) {
      out.push(...at(`#text${n}`));
      out.push({ role: 'assistant', content: t });
      n++;
    }
    text = [];
  };
  for (const b of blocks) {
    if (b.type === 'text' && typeof b.text === 'string' && b.text) text.push(b.text);
    else if (b.type === 'tool_use') {
      flush();
      const c = callOf(b);
      out.push(...at(c.id));
      out.push({ type: 'function_call', call_id: c.id, name: c.name, arguments: c.args });
    }
  }
  flush();
  out.push(...at('#end'));
  return out;
}

/** `src` — the provider and model (`carrySource`): only their own reasoning items go back. */
export function responsesInput(r: ARequest, src?: string): Json[] {
  const out: Json[] = [];
  for (const m of r.messages) {
    if (m.role === 'system') {
      const text = plainText(m.content);
      if (text) out.push({ role: 'system', content: text });
    } else if (m.role === 'user') {
      const { results, parts } = userContent(m.content);
      const media: MediaPart[] = [];
      for (const res of results) {
        out.push({ type: 'function_call_output', call_id: res.id, output: res.text || '(empty)' });
        media.push(...res.media);
      }
      const all: UserPart[] = [...media, ...parts];
      if (all.length) out.push({ role: 'user', content: inputParts(all) });
    } else out.push(...assistantItems(m.content, src));
  }
  return out;
}

/** The body of `POST …/responses` for the request; `effort` — the reasoning effort to send (null — none). */
export function responsesBody(r: ARequest, o: { effort: string | null; drop: Dropped; src?: string }): Json {
  const b: Json = { model: r.model, input: responsesInput(r, o.src), stream: true, store: false };
  if (r.system) b.instructions = r.system;
  if (!o.drop.has('include')) b.include = ['reasoning.encrypted_content'];
  if (r.maxTokens && !o.drop.has('max_tokens')) b.max_output_tokens = r.maxTokens;
  if (r.tools.length) {
    b.tools = r.tools.map((t) => ({ type: 'function', name: t.name, ...(t.description ? { description: t.description } : {}), parameters: plainSchema(t.schema), strict: false }));
    const tc = r.toolChoice;
    if (tc?.type === 'auto') b.tool_choice = 'auto';
    else if (tc?.type === 'any') b.tool_choice = 'required';
    else if (tc?.type === 'none') b.tool_choice = 'none';
    else if (tc?.type === 'tool' && typeof tc.name === 'string') b.tool_choice = { type: 'function', name: tc.name };
    if (!r.parallel && !o.drop.has('parallel')) b.parallel_tool_calls = false;
  }
  if (r.temperature !== null && !o.drop.has('temperature')) b.temperature = r.temperature;
  if (r.topP !== null && !o.drop.has('top_p')) b.top_p = r.topP;
  if (o.effort && !o.drop.has('reasoning')) b.reasoning = { effort: o.effort };
  return b;
}

/** Usage of a Responses answer: the cache in `input_tokens_details.cached_tokens`. */
export function responsesUsage(u: Json): AUsage {
  const det = isObj(u.input_tokens_details) ? u.input_tokens_details : {};
  return usageOf({ prompt: u.input_tokens, completion: u.output_tokens, cached: det.cached_tokens });
}

/**
 * A reasoning item as it goes back: what the service needs to read it again — without its `id`: with `store: false`
 * the service looks an item with an id up among the kept ones and finds none (Codex CLI sends them so too); without
 * `encrypted_content` (the service refused `include`) it is nothing to read — null.
 */
function keptReasoning(item: Json): Json | null {
  if (typeof item.encrypted_content !== 'string' || !item.encrypted_content) return null;
  const out: Json = { type: 'reasoning', summary: Array.isArray(item.summary) ? item.summary : [], encrypted_content: item.encrypted_content };
  if (Array.isArray(item.content)) out.content = item.content;
  return out;
}

const SHOWN = encodeCarry({});

/** The events of a Responses stream (or one whole response) → Anthropic's events on `out`. */
export class ResponsesTranslator {
  private readonly calls = new Map<string, { id: string; name: string; args: string }>();
  private readonly reasoning: { item: Json; before?: string }[] = [];
  private waiting: { item: Json; before?: string }[] = [];
  private readonly streamed = new Set<string>();
  private usage: AUsage | null = null;
  private cut = false;
  private called = false;
  private refused = false;
  private texts = 0;
  /** `response.completed` / `response.incomplete` came: the answer ended by the protocol */
  complete = false;

  /** `src` — the provider and model (`carrySource`), named in the carry this answer writes */
  constructor(
    private readonly out: AnthropicStream,
    private readonly src?: string,
  ) {}

  event(v: unknown): void {
    if (!isObj(v)) return;
    const t = typeof v.type === 'string' ? v.type : '';
    if (t === 'error') throw new StreamFailure(errorWords(v), statusOf(v.code));
    if (t === 'response.failed') this.failed(isObj(v.response) ? v.response : {});
    this.out.start();
    if (t === 'response.output_text.delta' || t === 'response.refusal.delta') {
      if (typeof v.item_id === 'string') this.streamed.add(v.item_id);
      if (t === 'response.refusal.delta') this.refused = true;
      if (typeof v.delta === 'string') this.out.text(v.delta);
    } else if (t === 'response.reasoning_summary_text.delta' || t === 'response.reasoning_text.delta') {
      if (typeof v.delta === 'string') this.out.thinking(v.delta, SHOWN);
    } else if (t === 'response.output_item.added' && isObj(v.item) && v.item.type === 'function_call') {
      const it = v.item;
      this.calls.set(keyOf(it.id, v.output_index), { id: typeof it.call_id === 'string' ? it.call_id : '', name: typeof it.name === 'string' ? it.name : '', args: typeof it.arguments === 'string' ? it.arguments : '' });
    } else if (t === 'response.function_call_arguments.delta') {
      const c = this.calls.get(keyOf(v.item_id, v.output_index));
      if (c && typeof v.delta === 'string') c.args += v.delta;
    } else if (t === 'response.function_call_arguments.done') {
      const c = this.calls.get(keyOf(v.item_id, v.output_index));
      if (c && typeof v.arguments === 'string') c.args = v.arguments;
    } else if (t === 'response.output_item.done' && isObj(v.item)) this.item(v.item, v.output_index);
    else if ((t === 'response.completed' || t === 'response.incomplete') && isObj(v.response)) this.completed(v.response);
  }

  /** A response that failed: its error's words and code. */
  private failed(resp: Json): never {
    const e = isObj(resp.error) ? resp.error : resp;
    throw new StreamFailure(errorWords(e), statusOf(e.code));
  }

  private item(it: Json, index: unknown): void {
    if (it.type === 'reasoning') {
      const kept = keptReasoning(it);
      if (!kept) return;
      const r = { item: kept };
      this.reasoning.push(r);
      this.waiting.push(r);
    } else if (it.type === 'function_call') {
      const c = this.calls.get(keyOf(it.id, index));
      // the item at its end may repeat the fields empty: the pieces that came before win then
      const id = (typeof it.call_id === 'string' && it.call_id) || c?.id || (typeof it.id === 'string' && it.id) || `call_${randomBytes(9).toString('hex')}`;
      const name = typeof it.name === 'string' && it.name ? it.name : (c?.name ?? '');
      const args = typeof it.arguments === 'string' && it.arguments ? it.arguments : (c?.args ?? '');
      if (!name) return;
      for (const r of this.waiting) r.before = id;
      this.waiting = [];
      this.out.tool({ id, name, args: callArgs(args) });
      this.called = true;
    } else if (it.type === 'message') {
      // the reasoning before a text: its place is that text (Claude Code keeps the text blocks in order)
      for (const r of this.waiting) r.before = `#text${this.texts}`;
      this.waiting = [];
      this.texts++;
      if (Array.isArray(it.content) && it.content.some((p) => isObj(p) && p.type === 'refusal')) this.refused = true;
      if (typeof it.id === 'string' && this.streamed.has(it.id)) return;
      if (Array.isArray(it.content))
        for (const p of it.content) if (isObj(p) && (p.type === 'output_text' || p.type === 'refusal')) this.out.text(typeof p.text === 'string' ? p.text : typeof p.refusal === 'string' ? p.refusal : '');
    }
  }

  private completed(resp: Json): void {
    this.complete = true;
    if (isObj(resp.usage)) this.usage = responsesUsage(resp.usage);
    const why = isObj(resp.incomplete_details) ? resp.incomplete_details.reason : null;
    if (resp.status === 'incomplete' && why === 'content_filter') this.refused = true;
    else if (resp.status === 'incomplete' && (why === 'max_output_tokens' || why === undefined || why === null)) this.cut = true;
  }

  /** A response not streamed (the service ignored `stream`): a failed one breaks off, else its output items in order, then its end. */
  whole(resp: Json): void {
    if (resp.status === 'failed' || (isObj(resp.error) && resp.status !== 'completed')) this.failed(resp);
    this.out.start();
    if (Array.isArray(resp.output)) resp.output.forEach((it, i) => isObj(it) && this.item(it, i));
    this.completed(resp);
  }

  end(): void {
    for (const r of this.waiting) r.before = '#end';
    this.waiting = [];
    if (this.reasoning.length) this.out.carry(encodeCarry({ src: this.src, ri: this.reasoning }));
    this.out.finish(this.cut ? 'max_tokens' : this.called ? 'tool_use' : this.refused ? 'refusal' : 'end_turn', this.usage ?? ZERO);
  }
}

const keyOf = (id: unknown, index: unknown): string => (typeof id === 'string' && id ? id : `#${String(index)}`);

function errorWords(e: Json): string {
  if (typeof e.message === 'string' && e.message) return e.message;
  if (isObj(e.error) && typeof e.error.message === 'string') return e.error.message;
  return JSON.stringify(e).slice(0, 300);
}

function statusOf(code: unknown): number {
  if (code === 'rate_limit_exceeded') return 429;
  if (code === 'context_length_exceeded' || code === 'invalid_request_error') return 400;
  if (code === 'server_is_overloaded' || code === 'slow_down') return 529;
  return 500;
}
