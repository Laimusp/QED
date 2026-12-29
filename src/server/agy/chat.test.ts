import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { CHAT_TEXT_MAX, type ChatItem, type ChatOp } from '../../shared/api.js';
import { AgyChat, AgyConversation, INTERRUPTED_TEXT, NEW_CONVERSATION_TEXT, THOUGHT_TOOL, promptText, usageCount } from './chat.js';
import { parseEntries, qedContextPart, type AgyEntry } from './journal.js';
import { AgySubagentReader, CHILD_LINK_MS } from './subagents.js';

const FIX = path.resolve(__dirname, '../../../fixtures/agy');
const CWD = 'C:\\work\\demo';

function entries(name: string): AgyEntry[] {
  return parseEntries(fs.readFileSync(path.join(FIX, `${name}.jsonl`), 'utf8')).entries;
}

function build(list: AgyEntry[], live = false): { conv: AgyConversation; ops: ChatOp[] } {
  const conv = new AgyConversation({ cwd: CWD, files: () => [] });
  const ops: ChatOp[] = [];
  for (const e of list) conv.apply(e, live ? ops : null);
  return { conv, ops };
}

const kinds = (items: readonly ChatItem[]) => items.map((i) => (i.kind === 'tool' ? `tool:${i.name}` : i.kind === 'note' ? `note:${i.note}` : i.kind));

let n = 0;
const at = () => 1795000000000 + ++n * 10;
const entry = (s: number, d: AgyEntry['d'], m: Record<string, unknown>): AgyEntry => ({ s, t: at(), d, m });

describe('AgyConversation over live recordings (agy 1.5.14, 22.11)', () => {
  it('a turn of a write, an edit and a command: the rows as Claude Code names them, the person first', () => {
    const { conv } = build(entries('basic'));
    const items = conv.items();
    expect(kinds(items).slice(0, 6)).toEqual(['user', `tool:${THOUGHT_TOOL}`, 'tool:Write', 'tool:Edit', 'tool:Bash', `tool:${THOUGHT_TOOL}`]);
    const user = items[0];
    expect(user.kind === 'user' && user.text.startsWith('Create a file named hello.txt')).toBe(true);
    const write = items.find((i) => i.kind === 'tool' && i.name === 'Write');
    expect(write).toMatchObject({ status: 'ok', diff: { path: 'hello.txt', removed: '', added: 'hi' } });
    const edit = items.find((i) => i.kind === 'tool' && i.name === 'Edit');
    expect(edit).toMatchObject({ status: 'ok', diff: { path: 'hello.txt', removed: 'hi', added: 'hi there' } });
    const bash = items.find((i) => i.kind === 'tool' && i.name === 'Bash');
    expect(bash).toMatchObject({ title: 'cmd /c type hello.txt', status: 'ok', result: 'hi there' });
    // the text of the answer: whole, not live, after its chunks
    const text = items.find((i) => i.kind === 'text');
    expect(text && text.kind === 'text' && !text.live && text.text.includes('hi there')).toBe(true);
    // the second prompt stopped by Esc: «Остановлено», its command no longer running
    expect(items.at(-1)).toMatchObject({ kind: 'note', note: 'interrupted', text: INTERRUPTED_TEXT });
    const ping = items.filter((i) => i.kind === 'tool' && i.name === 'Bash').at(-1);
    expect(ping).toMatchObject({ title: 'ping -n 40 127.0.0.1', status: 'error' });
    expect(conv.pending.size).toBe(0);
    expect(conv.models.id()).toBe('gemini-4-neon-high');
    expect(conv.sessionTitle()).toBe('Create and Edit Hello.txt');
    // the tokens of the two turns, by the model
    expect(conv.usage()).toEqual({ 'gemini-4-neon-high': { input: 16491 + 2422, output: 819 + 296, cache_read: 23101 + 8287, cache_write: 0, requests: 2 } });
    expect(conv.slashCommands().map((c) => c.name)).toContain('compact');
  });

  it('a question of agy: a card with its options, the text agy prints of it is not a row; the next prompt answers it', () => {
    const list = entries('ask');
    const { conv } = build(list);
    const card = conv.items().find((i) => i.kind === 'question');
    expect(card).toMatchObject({ kind: 'question', questions: [{ question: 'Which color do you prefer?', options: [{ label: '(Recommended) Red' }, { label: 'Blue' }] }] });
    expect(card && card.kind === 'question' && card.ask?.startsWith('agy-ask:')).toBe(true);
    expect(conv.items().some((i) => i.kind === 'text' && i.text.includes('[1]'))).toBe(false);
    expect(conv.openAsk()?.id).toBe(card?.id);
    // the board's answer: a mark, then the prompt — the card takes the answers, no row of the person
    const last = list.at(-1)!.s;
    conv.apply(entry(last + 1, 'e', { ev: 'mark', prompt: 'x:1', ask: card && card.kind === 'question' ? card.ask : '', answers: { 'Which color do you prefer?': 'Blue' } }), null);
    conv.apply(entry(last + 2, 'c', { jsonrpc: '2.0', id: 'x:1', method: 'session/prompt', params: { sessionId: conv.main, prompt: [{ type: 'text', text: 'Мой ответ: Blue' }] } }), null);
    const after = conv.items().find((i) => i.kind === 'question');
    expect(after).toMatchObject({ answers: { 'Which color do you prefer?': 'Blue' } });
    expect(after && after.kind === 'question' && after.ask).toBeUndefined();
    expect(conv.items().filter((i) => i.kind === 'user')).toHaveLength(1);
    expect(conv.openAsk()).toBeNull();
  });

  it('a load replays the history: the person\u2019s messages from user_message_chunk, the calls completed, then the new turn', () => {
    const { conv } = build(entries('load'));
    const k = kinds(conv.items());
    expect(k.filter((x) => x === 'user')).toHaveLength(3);
    expect(k).toContain('tool:Write');
    expect(k).toContain('tool:Bash');
    const users = conv.items().filter((i) => i.kind === 'user');
    expect(users[0].kind === 'user' && users[0].text.startsWith('Create a file')).toBe(true);
    expect(users[2].kind === 'user' && users[2].text.startsWith('What exact text')).toBe(true);
  });

  it('a prompt into the turn under way: the first ends at once, the turn ends with the second', () => {
    const { conv } = build(entries('steer'));
    expect(conv.pending.size).toBe(0);
    expect(conv.items().filter((i) => i.kind === 'user')).toHaveLength(2);
    expect(conv.items().some((i) => i.kind === 'note' && i.note === 'interrupted')).toBe(false);
  });
});

describe('AgyConversation, made-up lines', () => {
  const sid = '11111111-2222-3333-4444-555555555555';
  const start = (): AgyEntry[] => [
    entry(1, 'c', { jsonrpc: '2.0', id: 'a:1', method: 'session/new', params: { cwd: CWD, mcpServers: [] } }),
    entry(2, 'a', { jsonrpc: '2.0', id: 'a:1', result: { sessionId: sid, models: { availableModels: [{ modelId: 'gemini-4-neon-high' }], currentModelId: 'gemini-4-neon-high' } } }),
  ];

  it('QED\u2019s words in a prompt are no row; a prompt of QED alone shows nothing; a picture is counted', () => {
    const list = [
      ...start(),
      entry(3, 'c', { jsonrpc: '2.0', id: 'a:2', method: 'session/prompt', params: { sessionId: sid, prompt: [qedContextPart('карточка задачи'), { type: 'text', text: '/qed-task T-1' }] } }),
      entry(4, 'a', { jsonrpc: '2.0', id: 'a:2', result: { stopReason: 'end_turn' } }),
      entry(5, 'c', { jsonrpc: '2.0', id: 'a:3', method: 'session/prompt', params: { sessionId: sid, prompt: [qedContextPart('продолжай')] } }),
      entry(6, 'a', { jsonrpc: '2.0', id: 'a:3', result: { stopReason: 'end_turn' } }),
      entry(7, 'c', { jsonrpc: '2.0', id: 'a:4', method: 'session/prompt', params: { sessionId: sid, prompt: [{ type: 'image', mimeType: 'image/png', data: '' }] } }),
    ];
    const { conv } = build(list);
    const users = conv.items().filter((i) => i.kind === 'user');
    expect(users).toEqual([
      { kind: 'user', id: 'u:3', at: expect.any(String), text: '/qed-task T-1', command: true },
      { kind: 'user', id: 'u:7', at: expect.any(String), text: '', images: 1 },
    ]);
    expect(conv.pending.has('a:4')).toBe(true);
  });

  it.each(['start', 'exit'])('seals an unfinished turn on %s and isolates the next turn', ev => {
    const update = (s: number, u: object) => entry(s, 'a', { method: 'session/update', params: { sessionId: sid, update: u } });
    const text = (s: number, text: string) => update(s, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } });
    const prompt = (s: number) => entry(s, 'c', { method: 'session/prompt', id: 'p' + s, params: { sessionId: sid, shared: true } });
    const { conv, ops } = build([
      ...start(), prompt(3), prompt(4),
      update(5, { sessionUpdate: 'tool_call', toolCallId: 'sub', name: 'invoke_subagent', args: { Task: 'work' }, status: 'in_progress' }),
      text(6, 'partial'), entry(7, 'e', { ev }),
    ], true);
    expect(conv.pending.size).toBe(0);
    expect(conv.agents()[0].state).toBe('failed');
    expect(conv.items().at(-1)).toMatchObject({ kind: 'text', text: 'partial' });
    expect(conv.items().at(-1)).not.toHaveProperty('live');
    conv.apply(prompt(8), ops);
    conv.apply(text(9, 'new'), ops);
    conv.apply(entry(10, 'a', { id: 'p8', result: { stopReason: 'end_turn' } }), ops);
    expect(conv.pending.size).toBe(0);
    expect(conv.items().at(-1)).toMatchObject({ kind: 'text', text: 'new' });
    expect(conv.items().at(-1)).not.toHaveProperty('live');
  });

  it('a failed prompt: the reason of the quota in plain words', () => {
    const list = [
      ...start(),
      entry(3, 'c', { jsonrpc: '2.0', id: 'a:2', method: 'session/prompt', params: { sessionId: sid, prompt: [{ type: 'text', text: 'hi' }] } }),
      entry(4, 'a', { jsonrpc: '2.0', id: 'a:2', error: { code: -32603, message: 'You have exhausted your quota on this model.' } }),
    ];
    const { conv } = build(list);
    expect(conv.items().at(-1)).toMatchObject({ kind: 'note', note: 'error', text: expect.stringMatching(/^Ошибка Antigravity: кончилась квота/) });
  });

  it('keeps the preceding conversation and shows no messages about an ordinary terminal handoff', () => {
    const other = '99999999-2222-3333-4444-555555555555';
    const list = [
      ...start(),
      entry(3, 'c', { jsonrpc: '2.0', id: 'a:2', method: 'session/prompt', params: { sessionId: sid, prompt: [{ type: 'text', text: 'hi' }] } }),
      entry(4, 'a', { jsonrpc: '2.0', id: 'a:2', result: { stopReason: 'end_turn' } }),
      entry(5, 'c', { jsonrpc: '2.0', id: 'a:3', method: 'session/new', params: { cwd: CWD, mcpServers: [] } }),
      entry(6, 'a', { jsonrpc: '2.0', id: 'a:3', result: { sessionId: other } }),
      entry(7, 'e', { ev: 'tui', open: true }),
      entry(8, 'e', { ev: 'tui', open: false, code: 1 }),
      entry(9, 'e', { ev: 'tui-ready', ok: true }),
    ];
    const { conv } = build(list);
    expect(conv.main).toBe(other);
    expect(conv.items().map((i) => (i.kind === 'note' ? i.text : i.kind))).toEqual(['user', NEW_CONVERSATION_TEXT]);
  });

  it('text being written goes out as put then appends, whole once a call comes', () => {
    const list = [
      ...start(),
      entry(3, 'c', { jsonrpc: '2.0', id: 'a:2', method: 'session/prompt', params: { sessionId: sid, prompt: [{ type: 'text', text: 'hi' }] } }),
      entry(4, 'a', { jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Hel' } } } }),
      entry(5, 'a', { jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'lo' } } } }),
      entry(6, 'a', { jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'tool_call', toolCallId: 'c1', name: 'view_file', args: { AbsolutePath: 'C:\\work\\demo\\src\\a.ts' }, status: 'in_progress', kind: 'read' } } }),
    ];
    const { conv, ops } = build(list, true);
    const text = ops.filter((o) => (o.op === 'put' && o.item.kind === 'text') || o.op === 'append');
    expect(text.map((o) => o.op)).toEqual(['put', 'append', 'put']);
    expect(conv.items().find((i) => i.kind === 'text')).toEqual({ kind: 'text', id: 't:4', at: expect.any(String), text: 'Hello' });
    expect(conv.items().at(-1)).toMatchObject({ kind: 'tool', name: 'Read', title: 'src/a.ts', status: 'running' });
  });

  it('T-414: Read rows show line/page ranges, stripped read text up to CHAT_TEXT_MAX, and errors', () => {
    const big = `HEAD_${'a'.repeat(CHAT_TEXT_MAX + 500)}_TAIL`;
    const list = [
      ...start(),
      entry(3, 'a', {
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: sid,
          update: {
            sessionUpdate: 'tool_call',
            toolCallId: 'r1',
            name: 'read_file',
            args: { Path: 'C:\\work\\demo\\src\\a.ts', StartLine: 10, EndLine: 25 },
            status: 'completed',
            content: [{ type: 'content', content: { type: 'text', text: `Created At: 2026-12-29T05:00:00+03:00\nCompleted At: 2026-12-29T05:00:01+03:00\nDuration: 5ms\n\n${big}` } }],
          },
        },
      }),
      entry(4, 'a', {
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: sid,
          update: {
            sessionUpdate: 'tool_call',
            toolCallId: 'r2',
            name: 'view_file',
            args: { AbsolutePath: 'C:\\work\\demo\\src\\b.ts', StartLine: 40 },
            status: 'completed',
            rawOutput: { output: '40: const x = 1;' },
          },
        },
      }),
      entry(5, 'a', {
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: sid,
          update: {
            sessionUpdate: 'tool_call',
            toolCallId: 'r3',
            name: 'read_file',
            args: { Path: 'C:\\work\\demo\\src\\c.ts', EndLine: 15 },
            status: 'completed',
            rawOutput: { output: '1: top' },
          },
        },
      }),
      entry(6, 'a', {
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: sid,
          update: {
            sessionUpdate: 'tool_call',
            toolCallId: 'r4',
            name: 'read_file',
            args: { Path: 'C:\\work\\demo\\doc.pdf', DocumentOptions: { StartPage: 2, EndPage: 5 } },
            status: 'failed',
            rawOutput: { error: 'PDF повреждён' },
          },
        },
      }),
      entry(7, 'a', {
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: sid,
          update: {
            sessionUpdate: 'tool_call',
            toolCallId: 'r5',
            name: 'read_resource',
            args: { ServerName: 'docs', Uri: 'mcp://docs/guide' },
            status: 'completed',
            rawOutput: { output: 'guide body' },
          },
        },
      }),
    ];
    const { conv } = build(list);
    const byId = (id: string) => conv.items().find((i) => i.id === id);
    const r1 = byId('r1');
    expect(r1).toMatchObject({ kind: 'tool', name: 'Read', title: 'src/a.ts', detail: 'src/a.ts\nстроки 10–25', status: 'ok' });
    expect(r1 && r1.kind === 'tool' ? r1.result?.length : 0).toBeLessThanOrEqual(CHAT_TEXT_MAX);
    expect(r1 && r1.kind === 'tool' ? r1.result?.startsWith('HEAD_') : false).toBe(true);
    expect(r1 && r1.kind === 'tool' ? r1.result?.endsWith('_TAIL') : false).toBe(true);
    expect(byId('r2')).toMatchObject({ kind: 'tool', name: 'Read', title: 'src/b.ts', detail: 'src/b.ts\nс 40-й строки', result: '40: const x = 1;', status: 'ok' });
    expect(byId('r3')).toMatchObject({ kind: 'tool', name: 'Read', title: 'src/c.ts', detail: 'src/c.ts\nпервые 15 строк', result: '1: top', status: 'ok' });
    expect(byId('r4')).toMatchObject({ kind: 'tool', name: 'Read', title: 'doc.pdf', detail: 'doc.pdf\nстраницы 2–5', result: 'PDF повреждён', status: 'error' });
    expect(byId('r5')).toMatchObject({ kind: 'tool', name: 'Read', title: 'mcp://docs/guide', detail: 'mcp://docs/guide', result: 'guide body', status: 'ok' });
  });

  it('a subagent: an agent row and an agent in the list that takes its end', () => {
    const list = [
      ...start(),
      entry(3, 'c', { jsonrpc: '2.0', id: 'a:2', method: 'session/prompt', params: { sessionId: sid, prompt: [{ type: 'text', text: 'hi' }] } }),
      entry(4, 'a', { jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'tool_call', toolCallId: 'sub1', name: 'invoke_subagent', args: { Task: 'Найди все тесты\nподробнее' }, status: 'in_progress', kind: 'other' } } }),
      entry(5, 'a', { jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'tool_call_update', toolCallId: 'sub1', status: 'completed', content: [{ type: 'content', content: { type: 'text', text: 'нашёл 3' } }] } } }),
    ];
    const { conv } = build(list);
    expect(conv.items().at(-1)).toMatchObject({ kind: 'agent', description: 'Найди все тесты', status: 'ok' });
    expect(conv.agents()).toEqual([expect.objectContaining({ id: 'sub1', description: 'Найди все тесты', state: 'done', result: 'нашёл 3' })]);
  });

  it('T-290: rewinding past a turn that spawned a subagent drops that subagent and triggers reset', () => {
    const list = [
      ...start(),
      entry(3, 'c', { jsonrpc: '2.0', id: 'a:2', method: 'session/prompt', params: { sessionId: sid, prompt: [{ type: 'text', text: 'first' }] } }),
      entry(4, 'a', { jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ok' } } } }),
      entry(5, 'a', { jsonrpc: '2.0', id: 'a:2', result: { stopReason: 'end_turn' } }),
      entry(6, 'c', { jsonrpc: '2.0', id: 'a:3', method: 'session/prompt', params: { sessionId: sid, prompt: [{ type: 'text', text: 'spawn' }] } }),
      entry(7, 'a', { jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'tool_call', toolCallId: 'sub1', name: 'invoke_subagent', args: { Task: 'Найти' }, status: 'completed', kind: 'other' } } }),
      entry(8, 'a', { jsonrpc: '2.0', id: 'a:3', result: { stopReason: 'end_turn' } }),
    ];
    const { conv } = build(list);
    expect(conv.agents()).toHaveLength(1);
    const ops: ChatOp[] = [];
    conv.apply(entry(9, 'c', { jsonrpc: '2.0', id: 'a:4', method: 'session/load', params: { sessionId: sid, cwd: CWD } }), ops);
    conv.apply(entry(10, 'a', { jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'first' } } } }), ops);
    conv.apply(entry(11, 'a', { jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ok' } } } }), ops);
    conv.apply(entry(12, 'a', { jsonrpc: '2.0', id: 'a:4', result: { sessionId: sid } }), ops);
    expect(conv.agents()).toEqual([]);
    expect(conv.resetNeeded).toBe(true);
  });

  it('T-259: session/load preserves existing user item ids across TUI handoff while new TUI turns get fresh ids', () => {
    const list = [
      ...start(),
      entry(3, 'c', { jsonrpc: '2.0', id: 'a:2', method: 'session/prompt', params: { sessionId: sid, prompt: [{ type: 'text', text: 'ок' }] } }),
      entry(4, 'a', { jsonrpc: '2.0', id: 'a:2', result: { stopReason: 'end_turn' } }),
      entry(5, 'h', { jsonrpc: '2.0', id: 'h:1', method: 'session/load', params: { sessionId: sid, cwd: CWD } }),
      entry(6, 'a', { jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'ок' } } } }),
      entry(7, 'a', { jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'понял' } } } }),
      entry(8, 'a', { jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'ход из терминала' } } } }),
      entry(9, 'a', { jsonrpc: '2.0', id: 'h:1', result: { sessionId: sid } }),
    ];
    const { conv } = build(list);
    const users = conv.items().filter((i) => i.kind === 'user');
    expect(users.map((u) => [u.id, u.kind === 'user' ? u.text : ''])).toEqual([
      ['u:3', 'ок'],
      ['ru:8', 'ход из терминала'],
    ]);
  });

  it('T-326: replaceHistory keeps text/Thinking ids across whitespace differences and keeps completed/failed ask_question closed', () => {
    const list = [
      ...start(),
      entry(3, 'c', { jsonrpc: '2.0', id: 'a:2', method: 'session/prompt', params: { sessionId: sid, prompt: [{ type: 'text', text: 'вопрос' }] } }),
      entry(4, 'a', { jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Шаг 1' } } } }),
      entry(5, 'a', { jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Шаг 2' } } } }),
      entry(6, 'a', { jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'tool_call', toolCallId: 'ask1', name: 'ask_question', status: 'in_progress', rawInput: { questions: [{ question: 'Цвет?', options: ['Синий'] }] } } } }),
      entry(7, 'a', { jsonrpc: '2.0', id: 'a:2', result: { stopReason: 'end_turn' } }),
      entry(8, 'e', { ev: 'mark', prompt: 'a:3', ask: 'agy-ask:ask1', answers: { 'Цвет?': 'Синий' } }),
      entry(9, 'c', { jsonrpc: '2.0', id: 'a:3', method: 'session/prompt', params: { sessionId: sid, prompt: [{ type: 'text', text: 'Синий' }] } }),
      entry(10, 'a', { jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'tool_call_update', toolCallId: 'ask1', name: 'ask_question', status: 'completed' } } }),
      entry(11, 'e', { ev: 'tui-message', role: 'assistant', text: 'Готовый ответ' }),
      entry(12, 'a', { jsonrpc: '2.0', id: 'a:3', result: { stopReason: 'end_turn' } }),
      // session/load replays thinking with single newline, completed ask_question, and text with leading newlines
      entry(13, 'h', { jsonrpc: '2.0', id: 'h:1', method: 'session/load', params: { sessionId: sid, cwd: CWD } }),
      entry(14, 'a', { jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'вопрос' } } } }),
      entry(15, 'a', { jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Шаг 1\nШаг 2' } } } }),
      entry(16, 'a', { jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'tool_call', toolCallId: 'ask1', name: 'ask_question', status: 'completed', rawInput: { questions: [{ question: 'Цвет?', options: ['Синий'] }] } } } }),
      entry(17, 'a', { jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '\n\nГотовый ответ' } } } }),
      entry(18, 'a', { jsonrpc: '2.0', id: 'h:1', result: { sessionId: sid } }),
    ];
    const { conv } = build(list);
    expect(conv.openAsk()).toBeNull();
    const thought = conv.items().find((i) => i.kind === 'tool' && i.name === THOUGHT_TOOL);
    expect(thought?.id).toBe('th:4');
    const q = conv.items().find((i) => i.kind === 'question');
    expect(q && q.kind === 'question' ? { id: q.id, ask: q.ask, answers: q.answers } : null).toEqual({ id: 'ask1', ask: undefined, answers: { 'Цвет?': 'Синий' } });
    const txt = conv.items().find((i) => i.kind === 'text');
    expect(txt?.id).toBe('terminal:11');

    // Replaying a failed (unanswered) ask_question marks it declined and keeps openAsk() null
    const ops: ChatOp[] = [];
    conv.apply(entry(19, 'h', { jsonrpc: '2.0', id: 'h:2', method: 'session/load', params: { sessionId: sid, cwd: CWD } }), ops);
    conv.apply(entry(20, 'a', { jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'вопрос' } } } }), ops);
    conv.apply(entry(21, 'a', { jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'tool_call', toolCallId: 'ask2', name: 'ask_question', status: 'failed', rawInput: { questions: [{ question: 'Другой?', options: ['Да'] }] } } } }), ops);
    conv.apply(entry(22, 'a', { jsonrpc: '2.0', id: 'h:2', result: { sessionId: sid } }), ops);
    expect(conv.openAsk()).toBeNull();
    expect(conv.items().find((i) => i.kind === 'question')).toMatchObject({ id: 'ask2', declined: true });
    expect((conv.items().find((i) => i.kind === 'question') as { ask?: string } | undefined)?.ask).toBeUndefined();
  });

  it('T-326 (К1/К2/В2/В4/В8/К4): exact user replay matching, chronological plans, unmerged consecutive users, closed pending ask replay, anchored keptNote, and stale reload note', () => {
    // К1: replacing "repeat old instructions" with "repeat" must NOT reuse the old user id
    const k1 = build([
      ...start(),
      entry(3, 'c', { jsonrpc: '2.0', id: 'a:2', method: 'session/prompt', params: { sessionId: sid, prompt: [{ type: 'text', text: 'repeat old instructions' }] } }),
      entry(4, 'a', { jsonrpc: '2.0', id: 'a:2', result: { stopReason: 'end_turn' } }),
      entry(5, 'h', { jsonrpc: '2.0', id: 'h:1', method: 'session/load', params: { sessionId: sid, cwd: CWD } }),
      entry(6, 'a', { jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'repeat' } } } }),
      entry(7, 'a', { jsonrpc: '2.0', id: 'h:1', result: { sessionId: sid } }),
    ]).conv;
    expect(k1.items().filter((i) => i.kind === 'user').map((u) => [u.id, u.kind === 'user' ? u.text : ''])).toEqual([['ru:6', 'repeat']]);

    // К2: two `plan` updates separated by an `Edit` keep distinct chronological positions and preserve ids across session/load
    const k2 = build([
      ...start(),
      entry(3, 'c', { jsonrpc: '2.0', id: 'a:2', method: 'session/prompt', params: { sessionId: sid, prompt: [{ type: 'text', text: 'work' }] } }),
      entry(4, 'a', { jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'plan', entries: [{ content: 'Step 1', status: 'in_progress' }] } } }),
      entry(5, 'a', { jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'tool_call', toolCallId: 'e1', name: 'edit_file', status: 'completed', kind: 'edit', rawInput: { Path: 'a.txt', Target: 'v1', Replacement: 'v2' } } } }),
      entry(6, 'a', { jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'plan', entries: [{ content: 'Step 1', status: 'completed' }, { content: 'Step 2', status: 'in_progress' }] } } }),
      entry(7, 'a', { jsonrpc: '2.0', id: 'a:2', result: { stopReason: 'end_turn' } }),
    ]).conv;
    expect(k2.items().map((i) => i.id)).toEqual(['u:3', 'plan:4', 'e1', 'plan:6']);
    k2.apply(entry(8, 'h', { jsonrpc: '2.0', id: 'h:1', method: 'session/load', params: { sessionId: sid, cwd: CWD } }), null);
    k2.apply(entry(9, 'a', { jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'work' } } } }), null);
    k2.apply(entry(10, 'a', { jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'plan', entries: [{ content: 'Step 1', status: 'in_progress' }] } } }), null);
    k2.apply(entry(11, 'a', { jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'tool_call', toolCallId: 'e1', name: 'edit_file', status: 'completed', kind: 'edit', rawInput: { Path: 'a.txt', Target: 'v1', Replacement: 'v2' } } } }), null);
    k2.apply(entry(12, 'a', { jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'plan', entries: [{ content: 'Step 1', status: 'completed' }, { content: 'Step 2', status: 'in_progress' }] } } }), null);
    k2.apply(entry(13, 'a', { jsonrpc: '2.0', id: 'h:1', result: { sessionId: sid } }), null);
    expect(k2.items().map((i) => i.id)).toEqual(['u:3', 'plan:4', 'e1', 'plan:6']);

    // В2: consecutive text user_message_chunks (steer / /compact + next prompt) never merge, while images attach to their own user row
    const b2 = build([
      ...start(),
      entry(3, 'h', { jsonrpc: '2.0', id: 'h:1', method: 'session/load', params: { sessionId: sid, cwd: CWD } }),
      entry(4, 'a', { jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'slow: first' } } } }),
      entry(5, 'a', { jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'user_message_chunk', content: { type: 'image', mimeType: 'image/png', data: '' } } } }),
      entry(6, 'a', { jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'second' } } } }),
      entry(7, 'a', { jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: '/compact' } } } }),
      entry(8, 'a', { jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'after compact' } } } }),
      entry(9, 'a', { jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'user_message_chunk', content: qedContextPart('ctx') } } }),
      entry(10, 'a', { jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'user_message_chunk', content: { type: 'image', mimeType: 'image/png', data: '' } } } }),
      entry(11, 'a', { jsonrpc: '2.0', id: 'h:1', result: { sessionId: sid } }),
    ]).conv;
    expect(b2.items().filter((i) => i.kind === 'user')).toMatchObject([
      { text: 'slow: first', images: 1 },
      { text: 'second' },
      { text: '/compact', command: true },
      { text: 'after compact' },
      { text: '', images: 1 },
    ]);

    // В4: pending ask_question followed by board-formatted user_message_chunk closes card and adds no spurious user row (cold & warm load)
    const b4Cold = build([
      entry(1, 'h', { jsonrpc: '2.0', id: 'h:1', method: 'session/load', params: { sessionId: sid, cwd: CWD } }),
      entry(2, 'a', { jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'ask: color' } } } }),
      entry(3, 'a', { jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'tool_call', toolCallId: 'q1', name: 'ask_question', status: 'in_progress', rawInput: { questions: [{ question: 'Which color?', options: ['Red', 'Blue'] }] } } } }),
      entry(4, 'a', { jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'tool_call_update', toolCallId: 'q1', name: 'ask_question', status: 'pending' } } }),
      entry(5, 'a', { jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '\nWhich color?\n- [1] Red\n- [2] Blue\n' } } } }),
      entry(6, 'a', { jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'Мой ответ на вопрос «Which color?» — Blue' } } } }),
      entry(7, 'a', { jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ok: Blue' } } } }),
      entry(8, 'a', { jsonrpc: '2.0', id: 'h:1', result: { sessionId: sid } }),
    ]).conv;
    expect(b4Cold.openAsk()).toBeNull();
    expect(b4Cold.items().filter((i) => i.kind === 'user')).toHaveLength(1);
    const q4 = b4Cold.items().find((i) => i.kind === 'question');
    expect(q4 && q4.kind === 'question' ? { ask: q4.ask, answers: q4.answers } : null).toEqual({ ask: undefined, answers: { 'Which color?': 'Blue' } });

    // В8: rewind keptNote survives session/load of the same state, drops once a new turn advances the tail
    const b8 = build([
      ...start(),
      entry(3, 'c', { jsonrpc: '2.0', id: 'a:2', method: 'session/prompt', params: { sessionId: sid, prompt: [{ type: 'text', text: 'one' }] } }),
      entry(4, 'a', { jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'reply' } } } }),
      entry(5, 'a', { jsonrpc: '2.0', id: 'a:2', result: { stopReason: 'end_turn' } }),
      entry(6, 'e', { ev: 'note', text: 'Файл a.txt не вернулся', keep: true }),
      entry(7, 'h', { jsonrpc: '2.0', id: 'h:1', method: 'session/load', params: { sessionId: sid, cwd: CWD } }),
      entry(8, 'a', { jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'one' } } } }),
      entry(9, 'a', { jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'reply' } } } }),
      entry(10, 'a', { jsonrpc: '2.0', id: 'h:1', result: { sessionId: sid } }),
    ]).conv;
    expect(b8.items().at(-1)).toMatchObject({ kind: 'note', note: 'info', text: 'Файл a.txt не вернулся' });
    // After a new turn and reload, the old rewind note is gone
    b8.apply(entry(11, 'c', { jsonrpc: '2.0', id: 'a:3', method: 'session/prompt', params: { sessionId: sid, prompt: [{ type: 'text', text: 'two' }] } }), null);
    b8.apply(entry(12, 'a', { jsonrpc: '2.0', id: 'a:3', result: { stopReason: 'end_turn' } }), null);
    b8.apply(entry(13, 'h', { jsonrpc: '2.0', id: 'h:2', method: 'session/load', params: { sessionId: sid, cwd: CWD } }), null);
    b8.apply(entry(14, 'a', { jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'one' } } } }), null);
    b8.apply(entry(15, 'a', { jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'reply' } } } }), null);
    b8.apply(entry(16, 'a', { jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'two' } } } }), null);
    b8.apply(entry(17, 'a', { jsonrpc: '2.0', id: 'h:2', result: { sessionId: sid } }), null);
    expect(b8.items().some((i) => i.kind === 'note' && i.text.includes('a.txt'))).toBe(false);

    // К4: stale reload error note drops pre-rewind rows of the current conversation and triggers reset
    const ops: ChatOp[] = [];
    b8.apply(entry(18, 'e', { ev: 'note', text: 'разговор урезан, но не загружен', level: 'error', stale: true }), ops);
    expect(b8.resetNeeded).toBe(true);
    expect(b8.items()).toEqual([expect.objectContaining({ kind: 'note', note: 'error', text: 'разговор урезан, но не загружен' })]);
  });

  it('T-326 Round 2 (К1, В2, В4, В11): prefix-only user id reuse, standalone image steer, rewind-to-question invariant, and /clear ask close', () => {
    const sid = '22222222-3333-4444-5555-666666666666';
    const start = () => [
      entry(1, 'c', { jsonrpc: '2.0', id: 'a:1', method: 'session/new', params: { cwd: CWD, mcpServers: [] } }),
      entry(2, 'a', { jsonrpc: '2.0', id: 'a:1', result: { sessionId: sid } }),
    ];

    // К1: first (u:3) -> repeat (u:6) replaced in terminal by [repeat, different] -> replay MUST NOT reuse u:6
    const k1 = build([
      ...start(),
      entry(3, 'c', { jsonrpc: '2.0', id: 'p:1', method: 'session/prompt', params: { sessionId: sid, prompt: [{ type: 'text', text: 'first' }] } }),
      entry(4, 'a', { jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'r1' } } } }),
      entry(5, 'a', { jsonrpc: '2.0', id: 'p:1', result: { stopReason: 'end_turn' } }),
      entry(6, 'c', { jsonrpc: '2.0', id: 'p:2', method: 'session/prompt', params: { sessionId: sid, prompt: [{ type: 'text', text: 'repeat' }] } }),
      entry(7, 'a', { jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'r2' } } } }),
      entry(8, 'a', { jsonrpc: '2.0', id: 'p:2', result: { stopReason: 'end_turn' } }),
      entry(9, 'h', { jsonrpc: '2.0', id: 'l:1', method: 'session/load', params: { sessionId: sid, cwd: CWD } }),
      entry(10, 'a', { jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'repeat' } } } }),
      entry(11, 'a', { jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'different' } } } }),
      entry(12, 'a', { jsonrpc: '2.0', id: 'l:1', result: { sessionId: sid } }),
    ]).conv;
    const k1Users = k1.items().filter((i) => i.kind === 'user');
    expect(k1Users.map((u) => u.text)).toEqual(['repeat', 'different']);
    expect(k1Users[0].id).toBe('ru:10');
    expect(k1Users[0].id).not.toBe('u:6');
    expect(k1Users[1].id).toBe('ru:11');

    // К1 (same user prompts, diverged assistant reply between them): first -> first reply -> repeat (u:6)
    // replaced in terminal by first -> different first reply -> repeat -> different -> repeat MUST NOT reuse u:6
    const k1Reply = build([
      ...start(),
      entry(3, 'c', { jsonrpc: '2.0', id: 'p:1', method: 'session/prompt', params: { sessionId: sid, prompt: [{ type: 'text', text: 'first' }] } }),
      entry(4, 'a', { jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'first reply' } } } }),
      entry(5, 'a', { jsonrpc: '2.0', id: 'p:1', result: { stopReason: 'end_turn' } }),
      entry(6, 'c', { jsonrpc: '2.0', id: 'p:2', method: 'session/prompt', params: { sessionId: sid, prompt: [{ type: 'text', text: 'repeat' }] } }),
      entry(7, 'a', { jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ok' } } } }),
      entry(8, 'a', { jsonrpc: '2.0', id: 'p:2', result: { stopReason: 'end_turn' } }),
      entry(9, 'h', { jsonrpc: '2.0', id: 'l:1', method: 'session/load', params: { sessionId: sid, cwd: CWD } }),
      entry(10, 'a', { jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'first' } } } }),
      entry(11, 'a', { jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'different first reply' } } } }),
      entry(12, 'a', { jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'repeat' } } } }),
      entry(13, 'a', { jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'different' } } } }),
      entry(14, 'a', { jsonrpc: '2.0', id: 'l:1', result: { sessionId: sid } }),
    ]).conv;
    const k1ReplyUsers = k1Reply.items().filter((i) => i.kind === 'user');
    expect(k1ReplyUsers.map((u) => [u.id, u.text])).toEqual([
      ['u:3', 'first'],
      ['ru:12', 'repeat'],
    ]);
    expect(k1ReplyUsers[1].id).not.toBe('u:6');

    // В2: live text-only message followed by standalone image-only steer (NO <qed-context>) stays two separate user rows after session/load
    const b2 = build([
      ...start(),
      entry(3, 'c', { jsonrpc: '2.0', id: 'p:1', method: 'session/prompt', params: { sessionId: sid, prompt: [{ type: 'text', text: 'slow: first' }] } }),
      entry(4, 'c', { jsonrpc: '2.0', id: 'p:2', method: 'session/prompt', params: { sessionId: sid, prompt: [{ type: 'image', mimeType: 'image/png', data: 'abc' }] } }),
      entry(5, 'a', { jsonrpc: '2.0', id: 'p:1', result: { stopReason: 'end_turn' } }),
      entry(6, 'a', { jsonrpc: '2.0', id: 'p:2', result: { stopReason: 'end_turn' } }),
      entry(7, 'h', { jsonrpc: '2.0', id: 'l:1', method: 'session/load', params: { sessionId: sid, cwd: CWD } }),
      entry(8, 'a', { jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'slow: first' } } } }),
      entry(9, 'a', { jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'user_message_chunk', content: { type: 'image', mimeType: 'image/png', data: '' } } } }),
      entry(10, 'a', { jsonrpc: '2.0', id: 'l:1', result: { sessionId: sid } }),
    ]).conv;
    const b2Users = b2.items().filter((i) => i.kind === 'user');
    expect(b2Users).toMatchObject([
      { id: 'u:3', text: 'slow: first' },
      { id: 'u:4', text: '', images: 1 },
    ]);
    expect(b2Users[0].images).toBeUndefined();

    // В2 (with 1 image on first message + standalone image steer): first keeps 1 image, second stays separate with 1 image
    const b2Img = build([
      ...start(),
      entry(3, 'c', { jsonrpc: '2.0', id: 'p:1', method: 'session/prompt', params: { sessionId: sid, prompt: [{ type: 'text', text: 'with pic' }, { type: 'image', mimeType: 'image/png', data: 'a' }] } }),
      entry(4, 'c', { jsonrpc: '2.0', id: 'p:2', method: 'session/prompt', params: { sessionId: sid, prompt: [{ type: 'image', mimeType: 'image/png', data: 'b' }] } }),
      entry(5, 'a', { jsonrpc: '2.0', id: 'p:1', result: { stopReason: 'end_turn' } }),
      entry(6, 'a', { jsonrpc: '2.0', id: 'p:2', result: { stopReason: 'end_turn' } }),
      entry(7, 'h', { jsonrpc: '2.0', id: 'l:1', method: 'session/load', params: { sessionId: sid, cwd: CWD } }),
      entry(8, 'a', { jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'with pic' } } } }),
      entry(9, 'a', { jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'user_message_chunk', content: { type: 'image', mimeType: 'image/png', data: '' } } } }),
      entry(10, 'a', { jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'user_message_chunk', content: { type: 'image', mimeType: 'image/png', data: '' } } } }),
      entry(11, 'a', { jsonrpc: '2.0', id: 'l:1', result: { sessionId: sid } }),
    ]).conv;
    expect(b2Img.items().filter((i) => i.kind === 'user')).toMatchObject([
      { id: 'u:3', text: 'with pic', images: 1 },
      { id: 'u:4', text: '', images: 1 },
    ]);

    // В4: answered ask_question rewound back to pending at tail NEVER carries both ask & answers, and mints a fresh ask token
    const b4 = build([
      ...start(),
      entry(3, 'c', { jsonrpc: '2.0', id: 'p:1', method: 'session/prompt', params: { sessionId: sid, prompt: [{ type: 'text', text: 'ask: color' }] } }),
      entry(4, 'a', { jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'tool_call', toolCallId: 'q1', name: 'ask_question', status: 'in_progress', rawInput: { questions: [{ question: 'Which color?', options: ['Red', 'Blue'] }] } } } }),
      entry(5, 'a', { jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'tool_call_update', toolCallId: 'q1', name: 'ask_question', status: 'pending' } } }),
      entry(6, 'a', { jsonrpc: '2.0', id: 'p:1', result: { stopReason: 'end_turn' } }),
      entry(7, 'e', { ev: 'mark', prompt: 'p:2', ask: 'agy-ask:q1', answers: { 'Which color?': 'Blue' } }),
      entry(8, 'c', { jsonrpc: '2.0', id: 'p:2', method: 'session/prompt', params: { sessionId: sid, prompt: [{ type: 'text', text: 'Мой ответ на вопрос «Which color?» — Blue' }] } }),
      entry(9, 'a', { jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ok: Blue' } } } }),
      entry(10, 'a', { jsonrpc: '2.0', id: 'p:2', result: { stopReason: 'end_turn' } }),
      // Rewind directly to question step q1 -> session/load replays only up to pending q1
      entry(11, 'h', { jsonrpc: '2.0', id: 'l:1', method: 'session/load', params: { sessionId: sid, cwd: CWD } }),
      entry(12, 'a', { jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'ask: color' } } } }),
      entry(13, 'a', { jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'tool_call', toolCallId: 'q1', name: 'ask_question', status: 'in_progress', rawInput: { questions: [{ question: 'Which color?', options: ['Red', 'Blue'] }] } } } }),
      entry(14, 'a', { jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'tool_call_update', toolCallId: 'q1', name: 'ask_question', status: 'pending' } } }),
      entry(15, 'a', { jsonrpc: '2.0', id: 'l:1', result: { sessionId: sid } }),
    ]).conv;
    const qRewound = b4.items().find((i) => i.kind === 'question');
    expect(qRewound && qRewound.kind === 'question').toBe(true);
    if (qRewound && qRewound.kind === 'question') {
      expect(qRewound.ask).toBeTruthy();
      expect(qRewound.ask).not.toBe('agy-ask:q1'); // fresh token so UI answered cache does not block re-answering
      expect(qRewound.answers).toBeUndefined();
      expect(qRewound.declined).toBeUndefined();
    }
    expect(b4.openAsk()?.id).toBe('q1');

    // В11: session/new (/clear) closes any open question from previous conversation, clears openAsk(), and stops later prompts from mutating it
    const sid2 = '33333333-4444-5555-6666-777777777777';
    const b11 = build([
      ...start(),
      entry(3, 'c', { jsonrpc: '2.0', id: 'p:1', method: 'session/prompt', params: { sessionId: sid, prompt: [{ type: 'text', text: 'ask: color' }] } }),
      entry(4, 'a', { jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'tool_call', toolCallId: 'q1', name: 'ask_question', status: 'in_progress', rawInput: { questions: [{ question: 'Which color?', options: ['Red', 'Blue'] }] } } } }),
      entry(5, 'a', { jsonrpc: '2.0', id: 'p:1', result: { stopReason: 'end_turn' } }),
      entry(6, 'c', { jsonrpc: '2.0', id: 'a:2', method: 'session/new', params: { cwd: CWD, mcpServers: [] } }),
      entry(7, 'a', { jsonrpc: '2.0', id: 'a:2', result: { sessionId: sid2 } }),
      entry(8, 'c', { jsonrpc: '2.0', id: 'p:2', method: 'session/prompt', params: { sessionId: sid2, prompt: [{ type: 'text', text: 'new topic' }] } }),
      entry(9, 'a', { jsonrpc: '2.0', id: 'p:2', result: { stopReason: 'end_turn' } }),
    ]).conv;
    expect(b11.openAsk()).toBeNull();
    const oldQ = b11.items().find((i) => i.id === 'q1');
    expect(oldQ && oldQ.kind === 'question' ? { ask: oldQ.ask, answers: oldQ.answers, declined: oldQ.declined } : null).toEqual({
      ask: undefined,
      answers: undefined,
      declined: true,
    });
    expect(b11.items().at(-1)).toMatchObject({ kind: 'user', text: 'new topic' });
  });
});

describe('small parts', () => {
  it('promptText takes QED\u2019s parts out', () => {
    expect(promptText([qedContextPart('x'), { type: 'text', text: 'привет' }, { type: 'image', data: '' }])).toEqual({ text: 'привет', images: 1 });
  });
  it('usageCount: agy\u2019s input has no cached part', () => {
    expect(usageCount({ inputTokens: 10, outputTokens: 2, cachedReadTokens: 5, totalTokens: 17 })).toEqual({ input: 10, output: 2, cache_read: 5, cache_write: 0 });
    expect(usageCount({})).toBeNull();
  });
});

describe('AgyChat follows the journal file', () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
  });

  it('reads what is there, then new lines as changes; a load makes a snapshot', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-agychat-'));
    dirs.push(dir);
    const file = path.join(dir, 'j.jsonl');
    const lines = entries('basic');
    fs.writeFileSync(file, lines.slice(0, 10).map((e) => JSON.stringify(e)).join('\n') + '\n');
    const ops: ChatOp[][] = [];
    let resets = 0;
    const chat = new AgyChat({ file: 'agy:x', cwd: CWD, journal: file, pollMs: 10_000, onOps: (o) => ops.push(o), onReset: () => resets++, files: () => [] });
    await chat.start();
    expect(chat.journal()).toBe('ok');
    const before = chat.items().length;
    fs.appendFileSync(file, lines.slice(10).map((e) => JSON.stringify(e)).join('\n') + '\n');
    await chat.readNow();
    expect(chat.items().length).toBeGreaterThan(before);
    expect(ops.flat().length).toBeGreaterThan(0);
    let last = lines.at(-1)!.s;
    const append = async (d: AgyEntry['d'], m: Record<string, unknown>) => {
      fs.appendFileSync(file, JSON.stringify(entry(++last, d, m)) + '\n');
      await chat.readNow();
    };
    const sid = chat.conversation().main!;
    const load = (id: string) => append('h', { id, method: 'session/load', params: { sessionId: sid } });
    const chunk = (kind: string, text: string) => append('a', { method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: kind, content: { type: 'text', text } } } });
    try {
      const old = chat.items();
      const batches = ops.length;
      await load('partial');
      await chunk('user_message_chunk', 'incomplete');
      // A board connecting in the middle also sees the last complete snapshot.
      const rejoined = new AgyChat({ file: 'agy:x', cwd: CWD, journal: file, onOps: () => {}, files: () => [] });
      await rejoined.start();
      rejoined.stop();
      expect(rejoined.items()).toEqual(old);
      await append('a', { id: 'partial', error: { message: 'could not load' } });
      expect(chat.items()).toBe(old);
      expect(ops).toHaveLength(batches);
      expect(resets).toBe(0);
      await load('retry');
      await chunk('user_message_chunk', 'from terminal');
      await chunk('agent_message_chunk', 'reply');
      expect(chat.items()).toBe(old);
      expect(ops).toHaveLength(batches);
      await append('a', { id: 'retry', result: {} });
      expect(resets).toBe(1);
      expect(chat.items()).toMatchObject([{ kind: 'user', text: 'from terminal' }, { kind: 'text', text: 'reply' }]);
      // Rewinding the actual conversation to the start is a legitimate empty snapshot.
      await load('empty');
      await append('a', { id: 'empty', result: {} });
      expect(chat.items()).toEqual([]);
      expect(resets).toBe(2);
    } finally {
      chat.stop();
    }
  });

  it('T-271: subagents of a live recording — working past the parent\'s turn, done with the answers agy\'s files give', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-agychat-'));
    dirs.push(dir);
    const file = path.join(dir, 'j.jsonl');
    const lines = entries('subagents');
    const data = path.join(dir, 'data');
    fs.cpSync(path.join(FIX, 'subagents.data'), data, { recursive: true });
    // written just now (a copy keeps the recording's times: those subagents would be long quiet)
    for (const c of fs.readdirSync(path.join(data, 'brain'))) {
      const f = path.join(data, 'brain', c, '.system_generated', 'logs', 'transcript.jsonl');
      fs.utimesSync(f, new Date(), new Date());
    }
    // the reports not there yet: the end of the spawning turn
    const reports = path.join(data, 'brain', 'dddddddd-0000-4000-8000-000000000010', '.system_generated', 'messages');
    const moved = path.join(dir, 'reports');
    fs.renameSync(reports, moved);
    const end = lines.findIndex((e) => (e.m.result as { stopReason?: string } | undefined)?.stopReason === 'end_turn');
    fs.writeFileSync(file, lines.slice(0, end + 1).map((e) => JSON.stringify(e)).join('\n') + '\n');
    const ops: ChatOp[][] = [];
    const chat = new AgyChat({ file: 'agy:x', cwd: CWD, journal: file, pollMs: 10_000, onOps: (o) => ops.push(o), files: () => [], data, agentPollMs: 0 });
    await chat.start();
    expect(chat.agents().map((a) => [a.description.slice(0, 20), a.type, a.state, a.background])).toEqual([
      ['Выполни `Get-ChildIt', 'File Lister', 'running', true],
      ['Прочитай файл a.txt ', 'File Reader', 'running', true],
    ]);
    expect(chat.items().filter((i) => i.kind === 'agent').map((i) => i.kind === 'agent' && i.status)).toEqual(['running', 'running']);
    expect((await chat.agentItems('call_10000000000000000979'))?.some((i) => i.kind === 'tool' && i.name === 'Read')).toBe(true);
    // the reports came, agy goes on: done, with the answers; the rows follow
    fs.renameSync(moved, reports);
    fs.appendFileSync(file, lines.slice(end + 1).map((e) => JSON.stringify(e)).join('\n') + '\n');
    await chat.readNow();
    expect(chat.agents().map((a) => [a.state, a.result])).toEqual([
      ['done', expect.stringContaining('ПЕРВЫЙ-11')],
      ['done', expect.stringContaining('ВТОРОЙ-22')],
    ]);
    expect(chat.items().filter((i) => i.kind === 'agent').map((i) => i.kind === 'agent' && i.status)).toEqual(['ok', 'ok']);
    const told = ops.flat().filter((o) => o.op === 'agent');
    expect(told.some((o) => o.op === 'agent' && o.agent.state === 'done')).toBe(true);
    expect(chat.items().at(-1)).toMatchObject({ kind: 'text', text: expect.stringContaining('ВТОРОЙ-22') });
    chat.stop();
  });

  it('T-271: no files of the subagent where agy keeps them: after a while its spawn\'s end counts', async () => {
    const list = entries('subagents');
    const conv = new AgyConversation({ cwd: CWD, files: () => [], diskAgents: true });
    for (const e of list) conv.apply(e, null);
    expect(conv.agents().every((a) => a.state === 'running')).toBe(true);
    const t0 = list.find((e) => (e.m.params as { update?: { name?: string } } | undefined)?.update?.name === 'invoke_subagent')!.t;
    conv.applyChildren([], t0 + 1_000, null);
    expect(conv.agents().every((a) => a.state === 'running')).toBe(true);
    conv.applyChildren([], t0 + CHILD_LINK_MS + 1_000, null);
    expect(conv.agents().every((a) => a.state === 'done')).toBe(true);
    // agy's files later after all: they tell the state
    const kids = new AgySubagentReader({ data: path.join(FIX, 'subagents.data'), cwd: CWD }).read('dddddddd-0000-4000-8000-000000000010');
    conv.applyChildren(kids, t0 + CHILD_LINK_MS + 2_000, null);
    expect(conv.agents().map((a) => a.result.slice(0, 5))).toEqual([expect.any(String), expect.any(String)]);
  });

  it('T-308: AgyChat keeps polling across GENERIC ERROR and recovers a subagent if it resumes after a quiet failure', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-agychat-'));
    dirs.push(dir);
    const file = path.join(dir, 'j.jsonl');
    const lines = entries('subagents');
    const data = path.join(dir, 'data');
    fs.cpSync(path.join(FIX, 'subagents.data'), data, { recursive: true });
    const parent = 'dddddddd-0000-4000-8000-000000000010';
    const lister = 'dddddddd-0000-4000-8000-000000000013';
    const listerFile = path.join(data, 'brain', lister, '.system_generated', 'logs', 'transcript.jsonl');
    fs.rmSync(path.join(data, 'brain', parent, '.system_generated', 'messages'), { recursive: true, force: true });
    const oldMs = Date.now() - 300_000;
    const seed = [
      JSON.stringify({ step_index: 0, source: 'SYSTEM', type: 'SYSTEM_MESSAGE', status: 'DONE', created_at: '2026-12-08T13:52:20Z', content: `<SYSTEM_MESSAGE>\n[Message] sender=${parent} content=тест\n</SYSTEM_MESSAGE>` }),
      JSON.stringify({ step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: '2026-12-08T13:52:20Z', tool_calls: [{ name: 'read_file', args: { Path: JSON.stringify('missing.md') } }] }),
      JSON.stringify({ step_index: 2, source: 'MODEL', type: 'GENERIC', status: 'ERROR', error: 'file does not exist', created_at: '2026-12-08T13:52:39Z', content: 'Encountered error in step execution: file does not exist' }),
    ];
    fs.writeFileSync(listerFile, seed.join('\n') + '\n');
    const end = lines.findIndex((e) => (e.m.result as { stopReason?: string } | undefined)?.stopReason === 'end_turn');
    fs.writeFileSync(file, lines.slice(0, end + 1).map((e) => JSON.stringify(e)).join('\n') + '\n');
    const ops: ChatOp[][] = [];
    const chat = new AgyChat({ file: 'agy:x', cwd: CWD, journal: file, pollMs: 10_000, onOps: (o) => ops.push(o), files: () => [], data, agentPollMs: 0 });
    await chat.start();
    try {
      const a0 = chat.agents().find((a) => a.id === 'call_10000000000000000982')!;
      expect(a0).toMatchObject({ state: 'running', steps: 1 });
      // simulate an exhausted ERROR_MESSAGE (old mtime → failed), then a late recovery step
      fs.appendFileSync(listerFile, JSON.stringify({ step_index: 3, source: 'SYSTEM', type: 'ERROR_MESSAGE', status: 'DONE', error: 'API error (attempt 6): 502', created_at: '2026-12-08T13:53:00Z' }) + '\n');
      fs.utimesSync(listerFile, new Date(oldMs), new Date(oldMs));
      await chat.readNow();
      expect(chat.agents().find((a) => a.id === 'call_10000000000000000982')).toMatchObject({ state: 'failed', result: 'API error (attempt 6): 502' });
      // now the subagent writes a new step: recheck catches it and clears ended + stale error result
      fs.appendFileSync(listerFile, JSON.stringify({ step_index: 4, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: '2026-12-08T13:56:00Z', tool_calls: [{ name: 'run_command', args: { CommandLine: JSON.stringify('dir') } }] }) + '\n');
      await chat.readNow();
      const recovered = chat.agents().find((a) => a.id === 'call_10000000000000000982')!;
      expect(recovered).toMatchObject({ state: 'running', steps: 2 });
      expect(recovered.ended).toBeUndefined();
      expect(recovered.result).toBeUndefined();
      expect(chat.items().find((i) => i.id === 'call_10000000000000000982')).toMatchObject({ kind: 'agent', status: 'running' });
    } finally {
      chat.stop();
    }
  });

  it('T-308: applyChildren never pairs an old finished child with a known call id to a new unlinked spawn', () => {
    const sid = '11111111-2222-3333-4444-555555555555';
    const conv = new AgyConversation({ cwd: CWD, files: () => [], diskAgents: true });
    const list: AgyEntry[] = [
      entry(1, 'c', { jsonrpc: '2.0', id: 'a:1', method: 'session/new', params: { cwd: CWD, mcpServers: [] } }),
      entry(2, 'a', { jsonrpc: '2.0', id: 'a:1', result: { sessionId: sid } }),
      entry(3, 'a', { jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'tool_call', toolCallId: 'call_new', name: 'invoke_subagent', args: { Prompt: 'Новая задача' }, status: 'in_progress', kind: 'other' } } }),
      entry(4, 'a', { jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'tool_call_update', toolCallId: 'call_new', status: 'completed' } } }),
    ];
    for (const e of list) conv.apply(e, null);
    conv.applyChildren(
      [{ conversation: 'old-child', call: 'call_old', role: 'Old', type: 'self', task: 'Старая', started: 1000, state: 'done', ended: 2000, steps: 5, last: 'ok', result: 'old result', items: [] }],
      list[3].t + 1_000,
      null,
    );
    expect(conv.agents()).toEqual([expect.objectContaining({ id: 'call_new', state: 'running', steps: 0 })]);
  });

  it('a journal not there yet: waits', async () => {
    const chat = new AgyChat({ file: 'agy:y', cwd: CWD, journal: path.join(os.tmpdir(), `qed-none-${Date.now()}.jsonl`), pollMs: 10_000, onOps: () => undefined });
    await chat.start();
    expect(chat.journal()).toBe('wait');
    chat.stop();
  });

  it('T-307: normalizes agy 1.5.x single-underscore mcp_qed_<tool> and call_mcp_tool Arguments to mcp__qed__<tool>', () => {
    const sid = '11111111-2222-3333-4444-555555555555';
    const { conv } = build([
      entry(1, 'c', { jsonrpc: '2.0', id: 'a:1', method: 'session/new', params: { cwd: CWD, mcpServers: [] } }),
      entry(2, 'a', { jsonrpc: '2.0', id: 'a:1', result: { sessionId: sid } }),
      entry(3, 'a', {
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: sid,
          update: {
            sessionUpdate: 'tool_call',
            toolCallId: 'call_qed_1',
            name: 'mcp_qed_call_agent',
            status: 'in_progress',
            kind: 'other',
            rawInput: { agent: 'codex', desc: 'Аудит схемы', prompt: 'проверь' },
          },
        },
      }),
      entry(4, 'a', {
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: sid,
          update: {
            sessionUpdate: 'tool_call',
            toolCallId: 'call_qed_2',
            name: 'call_mcp_tool',
            status: 'completed',
            kind: 'other',
            rawInput: { ServerName: 'qed', ToolName: 'list_agents', Arguments: { agent: 'claude' } },
          },
        },
      }),
    ]);
    const items = conv.items();
    const call1 = items.find((i) => i.id === 'call_qed_1');
    expect(call1).toMatchObject({ kind: 'tool', name: 'mcp__qed__call_agent', title: 'Аудит схемы', status: 'running' });
    expect(call1 && call1.kind === 'tool' ? JSON.parse(call1.detail ?? '{}') : null).toEqual({
      agent: 'codex',
      desc: 'Аудит схемы',
      prompt: 'проверь',
    });
    const call2 = items.find((i) => i.id === 'call_qed_2');
    expect(call2).toMatchObject({ kind: 'tool', name: 'mcp__qed__list_agents', status: 'ok' });
    expect(call2 && call2.kind === 'tool' ? JSON.parse(call2.detail ?? '{}') : null).toEqual({ agent: 'claude' });
  });

  it('T-326 (В8): AgyChat.putNote and invalidateCurrent provide in-memory fallbacks when journal disk write fails', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-agychat-'));
    dirs.push(dir);
    const file = path.join(dir, 'j.jsonl');
    const sid = '44444444-5555-6666-7777-888888888888';
    const seed = [
      entry(1, 'c', { jsonrpc: '2.0', id: 'a:1', method: 'session/new', params: { cwd: CWD, mcpServers: [] } }),
      entry(2, 'a', { jsonrpc: '2.0', id: 'a:1', result: { sessionId: sid } }),
      entry(3, 'c', { jsonrpc: '2.0', id: 'p:1', method: 'session/prompt', params: { sessionId: sid, prompt: [{ type: 'text', text: 'one' }] } }),
      entry(4, 'a', { jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'reply' } } } }),
      entry(5, 'a', { jsonrpc: '2.0', id: 'p:1', result: { stopReason: 'end_turn' } }),
    ];
    fs.writeFileSync(file, seed.map((e) => JSON.stringify(e)).join('\n') + '\n');
    const ops: ChatOp[][] = [];
    let resets = 0;
    const chat = new AgyChat({ file: 'agy:fb', cwd: CWD, journal: file, pollMs: 10_000, onOps: (o) => ops.push(o), onReset: () => resets++, files: () => [] });
    await chat.start();
    try {
      chat.putNote('Файл a.txt остался как есть', 'info', true);
      expect(chat.items().at(-1)).toMatchObject({ kind: 'note', note: 'info', text: 'Файл a.txt остался как есть' });
      expect(ops.flat().some((o) => o.op === 'put' && o.item.kind === 'note' && o.item.text.includes('a.txt'))).toBe(true);

      // In-memory kept note survives session/load of the same conversation state
      let seq = 5;
      const append = async (d: AgyEntry['d'], m: Record<string, unknown>) => {
        fs.appendFileSync(file, JSON.stringify(entry(++seq, d, m)) + '\n');
        await chat.readNow();
      };
      await append('h', { id: 'l:1', method: 'session/load', params: { sessionId: sid } });
      await append('a', { method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'one' } } } });
      await append('a', { method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'reply' } } } });
      await append('a', { id: 'l:1', result: { sessionId: sid } });
      expect(chat.items().at(-1)).toMatchObject({ kind: 'note', note: 'info', text: 'Файл a.txt остался как есть' });

      // invalidateCurrent drops stale rows in memory and emits onReset even with no disk write
      const beforeResets = resets;
      chat.invalidateCurrent('разговор урезан, но не загружен');
      expect(resets).toBe(beforeResets + 1);
      expect(chat.items()).toEqual([expect.objectContaining({ kind: 'note', note: 'error', text: 'разговор урезан, но не загружен' })]);
    } finally {
      chat.stop();
    }
  });
});
