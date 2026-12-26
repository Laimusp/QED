/**
 * Shared helpers for the chat's tests (named *.test.ts so tsc keeps it out of dist; one smoke test inside): lines of a
 * Claude Code journal in the shape 2.1.310 writes them (see fixtures/chat/*.jsonl: lines of real journals, their paths
 * and texts replaced by neutral ones), temp
 * folders, waiting for a condition.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import type { ChatOp } from '../../shared/api.js';
import { makeTempDir } from '../../../test/helpers/temp.js';

export const HERE = path.dirname(fileURLToPath(import.meta.url));
export const CHAT_FIXTURES = path.resolve(HERE, '../../../fixtures/chat');
export const CWD = 'C:\\Users\\dev\\qed\\.qed\\wt\\T-053';
export const SESSION = 'dddddddd-0000-4000-8000-000000000688';

/**
 * A thinking block's signature in Anthropic's shape: base64 of a protobuf whose field 2 → field 1 → field 8 names the
 * block's kind (`narration`, `thinking`), as in fixtures/chat/live/thinking-kinds.jsonl; the rest is filler.
 */
export function signatureOf(kind: string): string {
  const field = (no: number, bytes: number[]) => [(no << 3) | 2, bytes.length, ...bytes];
  const kindMsg = [0x08, 0x13, 0x18, 0x02, 0x38, 0x01, ...field(8, [...Buffer.from(kind)])];
  const block = [...field(1, kindMsg), ...field(2, Array<number>(12).fill(7))];
  return Buffer.from([0x08, 0x04, ...field(2, block)]).toString('base64');
}

export function tmpDir(prefix = 'qed-chat-'): string {
  return makeTempDir(prefix);
}

/** Copies a fixture journal (and its agents' folder, if any) into `dir` as `<id>.jsonl`. */
export function copyFixture(name: string, dir: string, id = SESSION): string {
  const file = path.join(dir, `${id}.jsonl`);
  fs.copyFileSync(path.join(CHAT_FIXTURES, `${name}.jsonl`), file);
  const agents = path.join(CHAT_FIXTURES, name);
  if (fs.existsSync(agents)) fs.cpSync(agents, path.join(dir, id), { recursive: true });
  return file;
}

export async function waitFor(cond: () => boolean, ms = 5_000, what = 'condition'): Promise<void> {
  const until = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > until) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

export function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

type Obj = Record<string, unknown>;

/**
 * A journal being written: each message line points at the one before (`parentUuid`), times go up a second a line.
 * Methods return the line (JSON text, no newline); `lastUuid` — the uuid of the last message line.
 */
export class Journal {
  private static made = 0;
  lastUuid: string | null = null;
  private n = 0;
  private clock: number;
  /** each journal its own uuids, as Claude Code's are */
  private readonly prefix = (Journal.made++).toString(16).padStart(8, '0');
  constructor(
    private readonly o: { session?: string; side?: boolean; agentId?: string; start?: string } = {},
  ) {
    this.clock = Date.parse(o.start ?? '2026-10-24T10:00:00.000Z');
  }

  uuid(): string {
    return `${this.prefix}-0000-4000-8000-${String(++this.n).padStart(12, '0')}`;
  }

  /** the time of the next line (each line a second later) */
  tick(ms = 1_000): string {
    this.clock += ms;
    return new Date(this.clock).toISOString();
  }

  /** any message line: `user`, `assistant`, `attachment`, `system` */
  msg(type: string, body: Obj, opts: { parent?: string | null; uuid?: string; at?: string } = {}): string {
    const uuid = opts.uuid ?? this.uuid();
    const line = {
      parentUuid: opts.parent === undefined ? this.lastUuid : opts.parent,
      isSidechain: this.o.side === true,
      ...(this.o.agentId && { agentId: this.o.agentId }),
      type,
      ...body,
      uuid,
      timestamp: opts.at ?? this.tick(),
      userType: 'external',
      entrypoint: 'cli',
      cwd: CWD,
      sessionId: this.o.session ?? SESSION,
      version: '2.1.310',
      gitBranch: 'qed/T-053',
    };
    this.lastUuid = uuid;
    return JSON.stringify(line);
  }

  /** what the person typed in Claude Code's input */
  human(content: string | Obj[], opts: { parent?: string | null; uuid?: string } = {}): string {
    return this.msg('user', { message: { role: 'user', content }, origin: { kind: 'human' }, promptId: 'p1' }, opts);
  }

  /** a user line without `origin` (an agent's task, a peer's message, a command of Claude Code itself) */
  userLine(content: string | Obj[], extra: Obj = {}, opts: { parent?: string | null } = {}): string {
    return this.msg('user', { message: { role: 'user', content }, ...extra }, opts);
  }

  meta(content: string | Obj[]): string {
    return this.msg('user', { message: { role: 'user', content }, isMeta: true });
  }

  assistant(content: Obj[], model = 'claude-opus-5-5', extra: Obj = {}): string {
    return this.msg('assistant', {
      message: { model, id: `msg_${this.n}`, type: 'message', role: 'assistant', content, stop_reason: null },
      requestId: 'req_x',
      ...extra,
    });
  }

  thinking(): string {
    return this.assistant([{ type: 'thinking', thinking: '', signature: 'sig' }]);
  }

  /** What Claude told the person between steps: a thinking block whose signature is tagged `narration` (T-083, T-144). */
  narration(text: string): string {
    return this.assistant([{ type: 'thinking', thinking: text, signature: signatureOf('narration') }]);
  }

  text(text: string): string {
    return this.assistant([{ type: 'text', text }]);
  }

  call(name: string, input: Obj, id = `toolu_${String(++this.n).padStart(6, '0')}`): { line: string; id: string } {
    return { line: this.assistant([{ type: 'tool_use', id, name, input }]), id };
  }

  /** One answer of the model as Claude Code writes it: a line per block, one `message.id` (a thought, a text, calls). */
  answer(blocks: Obj[]): string[] {
    const msg = `msg_step_${++this.n}`;
    return blocks.map((b) =>
      this.msg('assistant', { message: { model: 'claude-opus-5-5', id: msg, type: 'message', role: 'assistant', content: [b], stop_reason: null }, requestId: 'req_x' }),
    );
  }

  /** A rewind kept in the journal (T-210, T-212): the conversation goes on from `leaf`, `cut` and all after it left — as Claude Code and the board write it. */
  rewound(leaf: string | null, cut?: string): string {
    return JSON.stringify({ type: 'last-prompt', leafUuid: leaf, explicit: true, rewound: true, ...(cut && { cutUuid: cut }), sessionId: this.o.session ?? SESSION });
  }

  result(id: string, content: string | Obj[], opts: { error?: boolean; data?: unknown; parent?: string } = {}): string {
    const block: Obj = { tool_use_id: id, type: 'tool_result', content };
    if (opts.error) block.is_error = true;
    return this.msg(
      'user',
      { message: { role: 'user', content: [block] }, promptId: 'p1', ...(opts.data !== undefined && { toolUseResult: opts.data }) },
      opts.parent ? { parent: opts.parent } : {},
    );
  }

  attachment(attachment: Obj): string {
    return this.msg('attachment', { attachment });
  }

  system(subtype: string, extra: Obj = {}, opts: { parent?: string | null } = {}): string {
    return this.msg('system', { subtype, level: 'info', isMeta: false, ...extra }, opts);
  }

  /** a turn's end as Claude Code writes it: two lines */
  stop(): string[] {
    return [this.system('stop_hook_summary', { hookCount: 1, hookInfos: [], hookErrors: [], preventedContinuation: false, stopReason: '' }), this.system('turn_duration', { durationMs: 1000 })];
  }

  queue(operation: string, content?: string, reason?: string): string {
    return JSON.stringify({
      type: 'queue-operation',
      operation,
      timestamp: this.tick(100),
      sessionId: this.o.session ?? SESSION,
      ...(content !== undefined && { content }),
      ...(reason && { reason }),
    });
  }

  /** a message (or notification) taken from the queue into the running turn; one with pictures — blocks */
  queued(prompt: string | Obj[], kind = 'human', extra: Obj = {}): string {
    return this.attachment({ type: 'queued_command', prompt, commandMode: kind === 'task-notification' ? 'task-notification' : 'prompt', origin: { kind }, ...extra });
  }

  mode(permissionMode: string): string {
    return JSON.stringify({ type: 'permission-mode', permissionMode, sessionId: this.o.session ?? SESSION });
  }

  /** a request dump: a line of the given size the chat must skip without decoding */
  blob(bytes = 1_000): string {
    return JSON.stringify({ type: 'api-request-blob', sessionId: this.o.session ?? SESSION, data: 'x'.repeat(bytes) });
  }

  /** the metadata Claude Code writes after each turn: kinds the chat skips */
  tail(): string[] {
    const s = this.o.session ?? SESSION;
    return [
      JSON.stringify({ type: 'last-prompt', lastPrompt: 'x', leafUuid: this.lastUuid, sessionId: s }),
      JSON.stringify({ type: 'custom-title', customTitle: 'T-053', sessionId: s }),
      JSON.stringify({ type: 'mode', mode: 'normal', sessionId: s }),
      JSON.stringify({ type: 'some-new-kind', what: 1, sessionId: s }),
    ];
  }
}

/** `<task-notification>` as Claude Code queues it. */
export function notification(n: { taskId: string; toolUseId?: string; status?: string; summary: string; result?: string; toolUses?: number }): string {
  return [
    '<task-notification>',
    `<task-id>${n.taskId}</task-id>`,
    ...(n.toolUseId ? [`<tool-use-id>${n.toolUseId}</tool-use-id>`] : []),
    `<output-file>C:\\Users\\dev\\AppData\\Local\\Temp\\claude\\x\\tasks\\${n.taskId}.output</output-file>`,
    ...(n.status ? [`<status>${n.status}</status>`] : []),
    `<summary>${n.summary}</summary>`,
    ...(n.result !== undefined ? ['<note>A task-notification fires each time this agent stops.</note>', `<result>${n.result}</result>`] : []),
    ...(n.toolUses !== undefined ? [`<usage><subagent_tokens>1000</subagent_tokens><tool_uses>${n.toolUses}</tool_uses><duration_ms>5000</duration_ms></usage>`] : []),
    '</task-notification>',
  ].join('\n');
}

/** Ops of one kind, for short expectations. */
export function opsSummary(ops: readonly ChatOp[]): string[] {
  return ops.map((op) => (op.op === 'put' ? `put ${op.item.id}${op.replace ? ` <- ${op.replace}` : ''}` : op.op === 'del' ? `del ${op.id}` : op.op === 'agent' ? `agent ${op.agent.id}` : `meta ${JSON.stringify({ ...op, op: undefined })}`));
}

describe('chat test helpers', () => {
  it('journal lines chain by parentUuid and carry the fields Claude Code writes', () => {
    const j = new Journal();
    const a = JSON.parse(j.human('привет')) as Obj;
    const b = JSON.parse(j.text('ответ')) as Obj;
    expect(a.parentUuid).toBeNull();
    expect(b.parentUuid).toBe(a.uuid);
    expect(fs.existsSync(path.join(CHAT_FIXTURES, 'session.jsonl'))).toBe(true);
  });
});
