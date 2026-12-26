/**
 * The conversation of a journal (T-053): items in the order of the file, tool results onto their calls, branches the
 * person left (Esc before an answer, /rewind) dropped, parallel calls kept, the queue of messages typed mid-turn,
 * notifications of background work, agents' rows. Lines in the shape Claude Code 2.1.310 writes them.
 */
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { ChatAgentItem, ChatItem, ChatOp, ChatPlanItem, ChatQuestionItem, ChatToolItem, ChatUserItem } from '../../shared/api.js';
import { CHAT_FIXTURES, Journal, notification, opsSummary } from './lines-testkit.js';
import { Conversation, type AgentLink } from './conversation.js';
import { parseLine } from './parse.js';

const CWD = 'C:\\Users\\dev\\qed\\.qed\\wt\\T-053';

function setup(opts: { agent?: boolean; link?: AgentLink; queueBase?: number } = {}) {
  const conv = new Conversation({ cwd: CWD, ...opts });
  const feed = (...lines: Array<string | string[]>) => {
    for (const l of lines.flat()) {
      const rec = parseLine(l);
      if (rec) conv.feed(rec);
    }
    return conv.takeOps();
  };
  const ids = () => conv.items().map((i) => i.id);
  const kinds = () => conv.items().map((i) => (i.kind === 'note' ? `note:${i.note}` : i.kind === 'user' && i.queued ? 'queued' : i.kind));
  const item = <T extends ChatItem>(id: string) => conv.items().find((i) => i.id === id) as T;
  return { conv, feed, ids, kinds, item };
}

/** applies ops the way a board does: put — new at the end / same id in place / replace's place; del */
function apply(list: ChatItem[], ops: readonly ChatOp[]): ChatItem[] {
  const out = [...list];
  for (const op of ops) {
    if (op.op === 'put') {
      const i = out.findIndex((x) => x.id === op.item.id);
      const r = op.replace ? out.findIndex((x) => x.id === op.replace) : -1;
      if (i >= 0) out[i] = op.item;
      else if (r >= 0) out[r] = op.item;
      else out.push(op.item);
    } else if (op.op === 'del') {
      const i = out.findIndex((x) => x.id === op.id);
      if (i >= 0) out.splice(i, 1);
    }
  }
  return out;
}

describe('items in the order of the file', () => {
  it('a turn: the person, Claude\'s text, a call running then done with its time, the model and mode once', () => {
    const j = new Journal();
    const { feed, conv, kinds, item } = setup();
    const u = j.human('Привет');
    const ops1 = feed(j.mode('bypassPermissions'), u, j.thinking(), j.text('Смотрю'));
    expect(ops1.filter((o) => o.op === 'meta')).toEqual([{ op: 'meta', mode: 'bypassPermissions' }, { op: 'meta', model: 'claude-opus-5-5' }]);
    const c = j.call('Bash', { command: 'npm test', description: 'Run tests' });
    feed(c.line);
    expect(item<ChatToolItem>(c.id)).toMatchObject({ kind: 'tool', name: 'Bash', title: 'npm test', status: 'running', detail: 'Run tests\n\nnpm test' });
    j.tick(4_000);
    const ops2 = feed(j.result(c.id, '42 passed'));
    expect(ops2).toEqual([{ op: 'put', item: expect.objectContaining({ id: c.id, status: 'ok', result: '42 passed', ms: 5_000 }) }]);
    feed(j.text('Готово'), j.stop(), j.tail(), j.mode('bypassPermissions'));
    expect(kinds()).toEqual(['user', 'text', 'tool', 'text']);
    expect(conv.model).toBe('claude-opus-5-5');
    expect(conv.mode).toBe('bypassPermissions');
  });

  it('the mode: a user line\'s `permissionMode` at once, a late `permission-mode` line after it — whichever comes later in the file', () => {
    const j = new Journal();
    const side = new Journal({ side: true });
    const { feed, conv } = setup();
    const userIn = (text: string, permissionMode: string) => j.msg('user', { message: { role: 'user', content: text }, origin: { kind: 'human' }, permissionMode });
    expect(opsSummary(feed(j.mode('plan')))).toEqual(['meta {"mode":"plan"}']);
    // the plan approved mid-turn; the next message starts its turn in bypass — the `permission-mode` line comes later
    const ops = feed(userIn('дальше', 'bypassPermissions'));
    expect(opsSummary(ops)).toEqual(['meta {"mode":"bypassPermissions"}', `put ${j.lastUuid}`]);
    expect(conv.mode).toBe('bypassPermissions');
    expect(feed(j.text('ok'), j.mode('bypassPermissions'))).not.toContainEqual(expect.objectContaining({ op: 'meta', mode: expect.anything() }));
    // an agent's line in the session's journal is not the session's mode; a line without the field changes nothing
    feed(side.msg('user', { message: { role: 'user', content: 'задача' }, permissionMode: 'default' }), j.result('toolu_x', 'r'));
    expect(conv.mode).toBe('bypassPermissions');
    // Shift+Tab later: the `permission-mode` line is the later word
    expect(opsSummary(feed(j.mode('acceptEdits')))).toEqual(['meta {"mode":"acceptEdits"}']);
  });

  it('parallel calls: each result points at its own call — no branch, both rows stay', () => {
    const j = new Journal();
    const { feed, item, ids } = setup();
    feed(j.human('прочитай два файла'));
    const a = j.call('Read', { file_path: `${CWD}\\a.ts` });
    const aUuid = j.lastUuid as string;
    const b = j.call('Read', { file_path: `${CWD}\\b.ts` });
    const bUuid = j.lastUuid as string;
    feed(a.line, b.line, j.result(a.id, 'A', { parent: bUuid }), j.result(b.id, 'B', { parent: bUuid }), j.result('toolu_unknown', 'x', { parent: aUuid }));
    expect(ids()).toHaveLength(3);
    expect(item<ChatToolItem>(a.id)).toMatchObject({ status: 'ok', result: 'A', title: 'a.ts' });
    expect(item<ChatToolItem>(b.id)).toMatchObject({ status: 'ok', result: 'B' });
  });

  it('an error result marks the call; a result of a call never seen is ignored', () => {
    const j = new Journal();
    const { feed, item } = setup();
    const c = j.call('Read', { file_path: 'x' });
    feed(c.line, j.result(c.id, '<tool_use_error>File does not exist.</tool_use_error>', { error: true }));
    expect(item<ChatToolItem>(c.id)).toMatchObject({ status: 'error', result: 'File does not exist.' });
  });
});

describe('branches the person left', () => {
  it('Esc before an answer and sent again: the first message (and what followed it) goes', () => {
    const j = new Journal();
    const { feed, ids, kinds } = setup();
    feed(j.human('первое'), j.text('ответ'), j.stop());
    const parent = j.lastUuid;
    const first = j.human('вопрос');
    const firstId = j.lastUuid as string;
    feed(first, j.attachment({ type: 'total_tokens_reminder' }), j.attachment({ type: 'output_style' }));
    const again = j.human('вопрос, исправленный', { parent });
    const ops = feed(again);
    expect(opsSummary(ops)).toEqual([`del ${firstId}`, `put ${j.lastUuid}`]);
    expect(kinds()).toEqual(['user', 'text', 'user']);
    expect(ids()).not.toContain(firstId);
  });

  it('/rewind to an earlier message: everything after its parent goes, the items before stay', () => {
    const j = new Journal();
    const { feed, kinds, item } = setup();
    feed(j.human('один'), j.text('раз'), j.stop());
    const before = j.lastUuid;
    feed(j.human('два'));
    const c = j.call('Bash', { command: 'ls' });
    feed(c.line, j.result(c.id, 'a'), j.text('два ответ'), j.stop(), j.human('три'), j.text('три ответ'));
    expect(kinds()).toEqual(['user', 'text', 'user', 'tool', 'text', 'user', 'text']);
    feed(j.human('два, но иначе', { parent: before }));
    expect(kinds()).toEqual(['user', 'text', 'user']);
    expect(item<ChatUserItem>(j.lastUuid as string).text).toBe('два, но иначе');
  });

  it('side chains of one moment (attachments of a session start) are no branch: the parent had no message before', () => {
    const j = new Journal();
    const { feed, kinds } = setup();
    const root = j.attachment({ type: 'hook_success' });
    const rootId = j.lastUuid;
    feed(root, j.attachment({ type: 'environment' }), j.attachment({ type: 'date' }), j.text('ответ без вопроса'));
    feed(j.human('сообщение', { parent: rootId }));
    expect(kinds()).toEqual(['text', 'user']);
  });

  it('a parent the file does not have (written later, or cut away) — no branch', () => {
    const j = new Journal();
    const { feed, kinds } = setup();
    feed(j.human('a'), j.text('b'), j.human('c', { parent: 'ffffffff-0000-4000-8000-000000000000' }), j.human('d', { parent: 'ffffffff-0000-4000-8000-000000000000' }));
    expect(kinds()).toEqual(['user', 'text', 'user', 'user']);
  });

  it('a compaction: a `compact` note, the history above stays', () => {
    const j = new Journal();
    const { feed, kinds } = setup();
    feed(j.human('a'), j.text('b'), j.stop());
    const logical = j.lastUuid;
    feed(
      j.system('compact_boundary', { content: 'Conversation compacted', logicalParentUuid: logical }, { parent: null }),
      j.userLine('This session is being continued from a previous conversation that ran out of context.', { isCompactSummary: true }),
      j.system('informational', { content: 'Compacted while idle, before the prompt cache expired' }),
      j.human('дальше'),
    );
    expect(kinds()).toEqual(['user', 'text', 'note:compact', 'user']);
  });

  it('lines of agents in the session\'s own journal (older versions) are not the session\'s', () => {
    const j = new Journal();
    const side = new Journal({ side: true });
    const { feed, kinds } = setup();
    feed(j.human('a'), side.human('задача агента'), side.text('агент думает'));
    expect(kinds()).toEqual(['user']);
  });
});

describe('the queue: messages typed while Claude works', () => {
  it('queued → shown last; items added meanwhile go before it; taken mid-turn → takes its place', () => {
    const j = new Journal();
    const { feed, conv, ids } = setup();
    feed(j.human('сделай'));
    const c = j.call('Bash', { command: 'sleep 10' });
    let board = apply([...conv.items()], feed(c.line));
    const text = '<pasted_content id="7">\nещё вот что\n</pasted_content id="7">';
    const ops1 = feed(j.queue('enqueue', text));
    expect(ops1).toEqual([{ op: 'put', item: { kind: 'user', id: 'queue:1', at: expect.any(String), text: 'ещё вот что', queued: true } }]);
    board = apply(board, ops1);
    const ops2 = feed(j.result(c.id, 'ok'), j.thinking());
    board = apply(board, ops2);
    const d = j.call('Read', { file_path: 'x' });
    const ops3 = feed(d.line);
    expect(opsSummary(ops3)).toEqual([`put ${d.id}`, 'del queue:1', 'put queue:1']);
    board = apply(board, ops3);
    expect(ids().at(-1)).toBe('queue:1');
    const ops4 = feed(j.queue('remove', text, 'absorbed_mid_turn'), j.result(d.id, 'x'), j.queued(text));
    const delivered = j.lastUuid as string;
    expect(opsSummary(ops4)).toEqual([`put ${d.id}`, `put ${delivered} <- queue:1`]);
    board = apply(board, ops4);
    expect(ids().at(-1)).toBe(delivered);
    expect(board.map((i) => i.id)).toEqual(ids());
    expect(conv.items().at(-1)).toMatchObject({ kind: 'user', text: 'ещё вот что' });
    expect(conv.items().at(-1)).not.toHaveProperty('queued');
  });

  it('taken mid-turn in a form its queued text does not match: the oldest message taken in leaves the queue (T-083)', () => {
    const j = new Journal();
    const { feed, conv } = setup();
    feed(j.human('сделай'));
    const c = j.call('Bash', { command: 'sleep 10' });
    feed(c.line, j.queue('enqueue', 'ещё вот что'), j.queue('remove', 'ещё вот что', 'absorbed_mid_turn'));
    const ops = feed(j.result(c.id, 'ok'), j.queued('ещё вот что, но иначе'));
    expect(opsSummary(ops)).toContain(`put ${j.lastUuid} <- queue:1`);
    expect(conv.items().some((i) => i.kind === 'user' && i.queued)).toBe(false);
  });

  it('left in the queue past the turn: dequeued, the next turn\'s message takes its place', () => {
    const j = new Journal();
    const { feed, ids } = setup();
    feed(j.human('a'), j.text('работаю'), j.queue('enqueue', 'потом это'), j.text('всё'), j.stop());
    expect(ids().at(-1)).toBe('queue:1');
    const ops = feed(j.queue('dequeue'), j.human('потом это'));
    expect(opsSummary(ops)).toEqual([`put ${j.lastUuid} <- queue:1`]);
  });

  it('taken back into the input line (remove without a reason, popAll) or handed to an agent — the row goes', () => {
    const j = new Journal();
    const { feed, ids } = setup();
    feed(j.human('a'), j.queue('enqueue', 'раз'), j.queue('enqueue', 'два'), j.queue('enqueue', 'три'));
    expect(ids()).toEqual([expect.any(String), 'queue:1', 'queue:2', 'queue:3']);
    expect(opsSummary(feed(j.queue('popAll', 'раз'), j.queue('popAll', 'два')))).toEqual(['del queue:1', 'del queue:2']);
    expect(opsSummary(feed(j.queue('remove', 'три', 'delivered_to_agent')))).toEqual(['del queue:3']);
    expect(opsSummary(feed(j.queue('remove', 'нет такого')))).toEqual([]);
  });

  it("what Claude Code queues itself is not shown: notifications, peers; a scheduled prompt's row goes when it starts", () => {
    const j = new Journal();
    const { feed, ids } = setup();
    feed(j.human('a'));
    const n = notification({ taskId: 'b1', toolUseId: 'toolu_x', status: 'completed', summary: 'Background command "x" completed (exit code 0)' });
    expect(feed(j.queue('enqueue', n), j.queue('enqueue', '<agent-message from="x">\nhi'))).toEqual([]);
    feed(j.queue('enqueue', 'Вахта: проверь прод'), j.stop(), j.queue('dequeue'));
    expect(ids().at(-1)).toBe('queue:3');
    const ops = feed(j.system('scheduled_task_fire', { content: 'Running scheduled task', prompt: 'Вахта: проверь прод' }), j.meta('Вахта: проверь прод'));
    expect(opsSummary(ops)).toEqual([`put ${ids().at(-1)}`, 'del queue:3', 'put queue:3', 'del queue:3']);
    expect(ids().filter((i) => i.startsWith('queue:'))).toEqual([]);
  });

  it('a slash command comes back under the name Claude Code ran (`/mod` → `/model`)', () => {
    const j = new Journal();
    const { feed } = setup();
    feed(j.human('a'), j.queue('enqueue', '/mod'), j.stop(), j.queue('dequeue'));
    const ops = feed(j.userLine('<command-name>/model</command-name>\n<command-message>model</command-message>\n<command-args></command-args>'));
    expect(opsSummary(ops)).toEqual([`put ${j.lastUuid} <- queue:1`]);
  });

  it('a queued message no line matched is gone after two ends of turns (one end is written as two lines)', () => {
    const j = new Journal();
    const { feed, ids } = setup();
    feed(j.human('a'), j.queue('enqueue', 'потерянное'), j.stop());
    expect(ids()).toContain('queue:1');
    feed(j.queue('dequeue'), j.human('что-то совсем другое'), j.text('ок'));
    expect(ids()).toContain('queue:1');
    expect(opsSummary(feed(j.stop()))).toEqual(['del queue:1']);
  });

  it('queue ids go on from `queueBase` (the next journal of one chat)', () => {
    const j = new Journal();
    const { feed, ids } = setup({ queueBase: 7 });
    feed(j.human('a'), j.queue('enqueue', 'x'));
    expect(ids().at(-1)).toBe('queue:8');
  });
});

describe('Esc while a message waits in the queue (T-085): Claude goes on with it', () => {
  /** lines at given times (ms after 10:00): an Esc and the `dequeue` it writes are ms apart */
  function esc() {
    const j = new Journal();
    const base = Date.parse('2026-10-26T10:00:00.000Z');
    const at = (ms: number) => new Date(base + ms).toISOString();
    const queue = (operation: string, ms: number, content?: string) =>
      JSON.stringify({ type: 'queue-operation', operation, timestamp: at(ms), sessionId: 's', ...(content !== undefined && { content }) });
    const human = (text: string, ms: number, parent: string | null) => j.msg('user', { message: { role: 'user', content: text }, origin: { kind: 'human' } }, { parent, at: at(ms) });
    const call = (id: string, ms: number) => j.msg('assistant', { message: { model: 'claude-opus-5-5', role: 'assistant', content: [{ type: 'tool_use', id, name: 'Bash', input: { command: 'sleep 60' } }] } }, { at: at(ms) });
    const result = (id: string, ms: number, parent: string) =>
      j.msg('user', { message: { role: 'user', content: [{ tool_use_id: id, type: 'tool_result', content: "The user doesn't want to proceed with this tool use.", is_error: true }] } }, { parent, at: at(ms) });
    const stopped = (ms: number, parent: string) => j.msg('user', { message: { role: 'user', content: [{ type: 'text', text: '[Request interrupted by user for tool use]' }] } }, { parent, at: at(ms) });
    const uuid = (line: string) => (JSON.parse(line) as { uuid: string }).uuid;
    return { j, queue, human, call, result, stopped, uuid, ...setup() };
  }

  it('the new turn\'s message after the note (2.1.310, as in the journal of T-083): the note stops nothing', () => {
    const { feed, conv, queue, human, call, result, stopped, uuid } = esc();
    const first = human('сделай', 0, null);
    const c = call('toolu_1', 1_000);
    feed(first, c, queue('enqueue', 5_000, 'ещё вот что'));
    const r = result('toolu_1', 8_020, uuid(c));
    const note = stopped(8_022, uuid(r));
    feed(queue('dequeue', 8_000), r, note, human('ещё вот что', 8_046, uuid(note)));
    expect(conv.goesOnAfter(uuid(note))).toBe(true);
    expect(conv.items().some((i) => i.id.startsWith('queue:'))).toBe(false);
  });

  it('the new turn\'s message before the note, beside the stopped turn\'s lines (a race of 2.1.296): the note stops nothing', () => {
    const { feed, conv, queue, human, call, result, stopped, uuid } = esc();
    const c = call('toolu_1', 1_000);
    feed(human('сделай', 0, null), c, queue('enqueue', 5_000, 'ещё вот что'));
    const r = result('toolu_1', 8_020, uuid(c));
    const note = stopped(8_020, uuid(r));
    feed(queue('dequeue', 8_000), human('ещё вот что', 8_011, uuid(c)), r, note);
    expect(conv.goesOnAfter(uuid(note))).toBe(true);
  });

  it('Esc again, now of the turn from the queue: that note stops Claude', () => {
    const { feed, conv, queue, human, call, result, stopped, uuid } = esc();
    const c = call('toolu_1', 1_000);
    feed(human('сделай', 0, null), c, queue('enqueue', 5_000, 'ещё вот что'));
    const r = result('toolu_1', 8_020, uuid(c));
    const first = stopped(8_022, uuid(r));
    const next = human('ещё вот что', 8_046, uuid(first));
    feed(queue('dequeue', 8_000), r, first, next);
    const second = stopped(8_900, uuid(next));
    feed(second);
    expect(conv.goesOnAfter(uuid(first))).toBe(true);
    expect(conv.goesOnAfter(uuid(second))).toBe(false);
  });

  it('a turn the queue started after a Stop, stopped by Esc a moment later: the note stops Claude', () => {
    const { feed, conv, j, queue, human, stopped, uuid } = esc();
    feed(human('сделай', 0, null), queue('enqueue', 2_000, 'ещё вот что'), j.stop());
    const next = human('ещё вот что', 5_010, null);
    feed(queue('dequeue', 5_000), next);
    const note = stopped(5_600, uuid(next));
    feed(note);
    expect(conv.goesOnAfter(uuid(note))).toBe(false);
  });

  it('when Claude Code began a turn (T-099): the `dequeue` that starts one, a message of the person — not a slash command taken out', () => {
    const { feed, conv, queue, human, call, result, stopped, uuid } = esc();
    const base = Date.parse('2026-10-26T10:00:00.000Z');
    expect(conv.turnAt).toBe(0);
    const c = call('toolu_1', 1_000);
    feed(human('сделай', 0, null), c, queue('enqueue', 5_000, 'ещё вот что'));
    expect(conv.turnAt).toBe(base);
    const r = result('toolu_1', 8_020, uuid(c));
    const note = stopped(8_022, uuid(r));
    feed(queue('dequeue', 8_010), r, note);
    expect(conv.turnAt).toBe(base + 8_010);
    feed(human('ещё вот что', 8_046, uuid(note)));
    expect(conv.turnAt).toBe(base + 8_046);
    // Claude Code's own command from the queue starts no turn of Claude's
    feed(queue('enqueue', 9_000, '/model'), queue('dequeue', 9_500));
    expect(conv.turnAt).toBe(base + 8_046);
  });

  it('a plain Esc, a slash command taken out, a `dequeue` long before: the note stops Claude', () => {
    const plain = esc();
    const c1 = plain.call('toolu_1', 1_000);
    const n1 = plain.stopped(3_000, plain.uuid(c1));
    plain.feed(plain.human('сделай', 0, null), c1, n1);
    expect(plain.conv.goesOnAfter(plain.uuid(n1))).toBe(false);

    const command = esc();
    const c2 = command.call('toolu_1', 1_000);
    const n2 = command.stopped(8_010, command.uuid(c2));
    command.feed(command.human('сделай', 0, null), c2, command.queue('enqueue', 5_000, '/model'), command.queue('dequeue', 8_000), n2);
    expect(command.conv.goesOnAfter(command.uuid(n2))).toBe(false);

    const stale = esc();
    const c3 = stale.call('toolu_1', 1_000);
    const n3 = stale.stopped(9_000, stale.uuid(c3));
    stale.feed(stale.human('сделай', 0, null), stale.queue('dequeue', 500), c3, n3);
    expect(stale.conv.goesOnAfter(stale.uuid(n3))).toBe(false);
  });
});

describe('Esc before Claude answered (T-079): Claude Code put the message back into its input', () => {
  /** a turn answered, then the message `text` and what came after it; `escAt` — a moment after the last line */
  function stopped(text: string, ...after: Array<(j: Journal) => string | string[]>) {
    const j = new Journal();
    const s = setup();
    s.feed(j.human('первое'), j.text('ответ'), j.stop());
    const parent = j.lastUuid;
    s.feed(j.human(text));
    const id = j.lastUuid as string;
    for (const f of after) s.feed(f(j));
    const escAt = Date.parse(j.tick(300));
    return { ...s, j, id, parent, escAt };
  }

  it('only thoughts after it: the message and what followed go, its `del` marked `back`; once', () => {
    const s = stopped('сделай кэш', (j) => j.attachment({ type: 'total_tokens_reminder' }), (j) => j.thinking(), (j) => j.narration('Смотрю, где кэш'));
    expect(s.kinds()).toEqual(['user', 'text', 'user', 'text']);
    expect(s.conv.takeBack(s.escAt)).toMatchObject({ kind: 'user', id: s.id, text: 'сделай кэш' });
    const ops = s.conv.takeOps();
    expect(ops.filter((o) => o.op === 'del')).toHaveLength(2);
    expect(ops).toContainEqual({ op: 'del', id: s.id, back: true });
    expect(s.kinds()).toEqual(['user', 'text']);
    expect(s.conv.takeBack(s.escAt + 5_000)).toBeUndefined();
    // the next message starts from the same line, as Claude Code writes it: nothing more goes
    const ops2 = s.feed(s.j.human('сделай кэш на 60 с', { parent: s.parent }));
    expect(opsSummary(ops2)).toEqual([`put ${s.j.lastUuid}`]);
    expect(s.kinds()).toEqual(['user', 'text', 'user']);
  });

  it('the note of the Esc after it answers nothing: it goes with the message', () => {
    const s = stopped('вопрос', (j) => j.thinking(), (j) => j.userLine([{ type: 'text', text: '[Request interrupted by user]' }]));
    expect(s.kinds()).toEqual(['user', 'text', 'user', 'note:interrupted']);
    expect(s.conv.takeBack(s.escAt)?.id).toBe(s.id);
    expect(s.kinds()).toEqual(['user', 'text']);
  });

  it('Claude answered — a word, a call, an error, the turn ended: Claude Code keeps the message, so does the chat', () => {
    const cases: Array<Array<(j: Journal) => string | string[]>> = [
      [(j) => j.text('Смотрю')],
      [(j) => j.call('Read', { file_path: 'C:\a.ts' }).line],
      [(j) => j.assistant([{ type: 'text', text: 'API Error: 500' }], '<synthetic>', { isApiErrorMessage: true })],
      [(j) => j.stop()],
      [(j) => j.userLine(notification({ taskId: 'a1', status: 'completed', summary: 'Background command "ls" completed (exit code 0)' }), { origin: { kind: 'task-notification' } })],
    ];
    for (const after of cases) {
      const s = stopped('вопрос', ...after);
      const before = s.ids();
      expect(s.conv.takeBack(s.escAt)).toBeUndefined();
      expect(s.conv.takeOps()).toEqual([]);
      expect(s.ids()).toEqual(before);
    }
  });

  it('nothing goes: a message written after the Esc, a slash command, a message waiting in the queue, an agent\'s journal', () => {
    const late = stopped('вопрос');
    expect(late.conv.takeBack(late.escAt - 1_000)).toBeUndefined();
    const cmd = stopped('/model opus');
    expect(cmd.conv.takeBack(cmd.escAt)).toBeUndefined();
    const queued = stopped('вопрос', (j) => j.queue('enqueue', 'и ещё'));
    expect(queued.conv.takeBack(queued.escAt)).toBeUndefined();
    const j = new Journal({ side: true });
    const agent = setup({ agent: true });
    agent.feed(j.userLine('задача агента'));
    expect(agent.conv.takeBack(Date.parse(j.tick()))).toBeUndefined();
  });

  it('a live journal (2.1.310): the message Esc stopped before an answer goes; the next one from the same line stays alone', () => {
    const lines = fs.readFileSync(path.join(CHAT_FIXTURES, 'live', 'esc-before-answer.jsonl'), 'utf8').split('\n');
    const next = lines.findIndex((l) => l.includes('"content":"Закрой"'));
    const conv = new Conversation({ cwd: CWD });
    for (const line of lines.slice(0, next)) {
      const rec = parseLine(line);
      if (rec) conv.feed(rec);
    }
    conv.takeOps();
    const back = conv.takeBack(Date.parse('2026-10-25T18:16:45.000Z'));
    expect(back?.text).toBe('Пересобери и закрой задачу');
    for (const line of lines.slice(next)) {
      const rec = parseLine(line);
      if (rec) conv.feed(rec);
    }
    const users = conv.items().filter((i): i is ChatUserItem => i.kind === 'user');
    expect(users.map((u) => u.text)).toEqual(['Закрой']);
  });
});

describe('agents, questions, plans', () => {
  function link(): AgentLink & { calls: string[]; notices: string[] } {
    const l = {
      calls: [] as string[],
      notices: [] as string[],
      called(id: string) {
        l.calls.push(id);
      },
      answered() {},
      notified(n: { taskId: string }) {
        l.notices.push(n.taskId);
        return n.taskId.startsWith('a') ? { description: 'Изучить код' } : undefined;
      },
      peer() {},
    };
    return l;
  }

  it('an agent in the background: the row runs until the notification of its end; a note says it ended', () => {
    const j = new Journal();
    const l = link();
    const { feed, item, kinds } = setup({ link: l });
    const c = j.call('Agent', { description: 'Изучить код', subagent_type: 'Explore', prompt: 'p', run_in_background: true });
    feed(c.line);
    expect(l.calls).toEqual([c.id]);
    expect(item<ChatAgentItem>(c.id)).toEqual({ kind: 'agent', id: c.id, at: expect.any(String), description: 'Изучить код', type: 'Explore', background: true, status: 'running' });
    feed(j.result(c.id, 'Async agent launched successfully.', { data: { isAsync: true, status: 'async_launched', agentId: 'a1' } }));
    expect(item<ChatAgentItem>(c.id)).toMatchObject({ status: 'running', agent: 'a1', background: true });
    feed(j.stop(), j.userLine(notification({ taskId: 'a1', toolUseId: c.id, status: 'completed', summary: 'Agent "Изучить код" finished', result: 'итог' }), { origin: { kind: 'task-notification' } }));
    expect(item<ChatAgentItem>(c.id).status).toBe('ok');
    expect(kinds()).toEqual(['agent', 'note:info']);
    expect(item(j.lastUuid as string)).toMatchObject({ note: 'info', text: 'Агент «Изучить код» закончил' });
  });

  it('an agent stopped while its own background work goes on (live 2.1.330): the row runs on, the note says it waits; the flag as a string', () => {
    const j = new Journal();
    const { feed, item } = setup({ link: link() });
    // Claude wrote `"true"`, Claude Code took it
    const c = j.call('Agent', { description: 'Изучить код', subagent_type: 'general-purpose', prompt: 'p', run_in_background: 'true' });
    feed(c.line);
    expect(item<ChatAgentItem>(c.id)).toMatchObject({ background: true, status: 'running' });
    feed(j.result(c.id, 'Async agent launched successfully.', { data: { isAsync: true, status: 'async_launched', agentId: 'a1' } }));
    const waits = notification({ taskId: 'a1', toolUseId: c.id, status: 'completed', summary: 'Agent "Изучить код" is waiting on its own background work', result: 'жду команду' });
    feed(j.stop(), j.userLine(waits, { origin: { kind: 'task-notification' } }));
    expect(item<ChatAgentItem>(c.id)).toMatchObject({ status: 'running', agent: 'a1' });
    expect(item(j.lastUuid as string)).toMatchObject({ note: 'info', text: 'Агент «Изучить код» ждёт свою фоновую работу' });
    feed(j.stop(), j.userLine(notification({ taskId: 'a1', status: 'completed', summary: 'Agent "Изучить код" finished', result: 'итог' }), { origin: { kind: 'task-notification' } }));
    expect(item(j.lastUuid as string)).toMatchObject({ note: 'info', text: 'Агент «Изучить код» закончил' });
  });

  it('a foreground agent answers in its result; a failed launch is an error; the agents\' side sets the state later', () => {
    const j = new Journal();
    const { feed, item, conv } = setup({ link: link() });
    const fg = j.call('Agent', { description: 'd', prompt: 'p' });
    feed(fg.line, j.result(fg.id, 'wrapped', { data: { status: 'completed', agentId: 'a2', content: [{ type: 'text', text: 'ответ' }] } }));
    expect(item<ChatAgentItem>(fg.id)).toMatchObject({ status: 'ok', agent: 'a2', background: false });
    const bad = j.call('Agent', { description: 'd', prompt: 'p', name: 'x' });
    feed(bad.line, j.result(bad.id, 'Teammates cannot spawn other teammates', { error: true, data: 'Error: Teammates cannot spawn other teammates' }));
    expect(item<ChatAgentItem>(bad.id).status).toBe('error');
    conv.agentState(fg.id, 'a2', 'running');
    expect(item<ChatAgentItem>(fg.id).status).toBe('running');
    expect(conv.takeOps()).toHaveLength(1);
    conv.agentState(fg.id, 'a2', 'running');
    expect(conv.takeOps()).toHaveLength(0);
  });

  it('notifications of background work that is not an agent: commands and monitors in Russian', () => {
    const j = new Journal();
    const { feed, conv } = setup({ link: link() });
    const note = (summary: string, extra: Record<string, string> = {}) => {
      feed(j.queued(notification({ taskId: 'b9', status: extra.status ?? 'completed', summary }), 'task-notification'));
      return (conv.items().at(-1) as { text: string }).text;
    };
    expect(note('Background command "Install deps" completed (exit code 0)')).toBe('Фоновая команда «Install deps»: код выхода 0');
    expect(note('Background command "Vite" failed with exit code 1', { status: 'failed' })).toBe('Фоновая команда «Vite» упала: код выхода 1');
    expect(note('Background command "srv" was stopped', { status: 'killed' })).toBe('Фоновая команда «srv» остановлена');
    expect(note('Monitor "watch" stream ended')).toBe('Наблюдение «watch» закончилось');
    expect(note('MCP task k1 (codex/codex) completed.')).toBe('MCP task k1 (codex/codex) completed.');
  });

  it('a question: answered (by its result), declined (Esc — no answers will come)', () => {
    const j = new Journal();
    const { feed, item } = setup();
    const q = j.call('AskUserQuestion', { questions: [{ question: 'Цвет?', header: 'Цвет', multiSelect: false, options: [{ label: 'синий', description: '' }] }] });
    feed(q.line);
    expect(item<ChatQuestionItem>(q.id)).toEqual({ kind: 'question', id: q.id, at: expect.any(String), questions: [{ question: 'Цвет?', header: 'Цвет', multiSelect: false, options: [{ label: 'синий', description: '' }] }] });
    feed(j.result(q.id, 'Your questions have been answered: "Цвет?"="синий". You can now continue.', { data: { questions: [], answers: { 'Цвет?': 'синий' } } }));
    expect(item<ChatQuestionItem>(q.id).answers).toEqual({ 'Цвет?': 'синий' });
    const q2 = j.call('AskUserQuestion', { questions: [{ question: 'Куда?', header: 'Куда', options: [] }] });
    feed(q2.line, j.result(q2.id, 'Your questions have been answered: "Куда?"="туда".'));
    expect(item<ChatQuestionItem>(q2.id).answers).toEqual({ 'Куда?': 'туда' });
    const q3 = j.call('AskUserQuestion', { questions: [{ question: 'Ещё?', header: 'Ещё', options: [] }] });
    feed(q3.line, j.result(q3.id, "The user doesn't want to proceed with this tool use.", { error: true, data: 'User rejected tool use' }));
    expect(item<ChatQuestionItem>(q3.id).declined).toBe(true);
    expect(item<ChatQuestionItem>(q3.id)).not.toHaveProperty('answers');
  });

  it('a plan left in its file (`{}` as the input): the file as Claude wrote and edited it; the approved one from the result', () => {
    const j = new Journal();
    const { feed, item } = setup();
    const file = 'C:\\Users\\dev\\.claude\\plans\\demo-1272.md';
    const w = j.call('Write', { file_path: file, content: '# План\n\n1. шаг\n' });
    feed(w.line, j.result(w.id, 'File created successfully'));
    const p = j.call('ExitPlanMode', {});
    feed(p.line);
    expect(item<ChatPlanItem>(p.id).plan).toBe('# План\n\n1. шаг\n');
    feed(j.result(p.id, 'PreToolUse:ExitPlanMode hook error: добавь пункт 2', { error: true, data: 'Error: PreToolUse:ExitPlanMode hook error: добавь пункт 2' }));
    const e = j.call('Edit', { file_path: 'c:/users/dev/.claude/plans/demo-1272.md', old_string: '1. шаг\n', new_string: '1. шаг\n2. второй\n' });
    feed(e.line, j.result(e.id, 'updated'));
    const p2 = j.call('ExitPlanMode', { planFilePath: file });
    feed(p2.line);
    expect(item<ChatPlanItem>(p2.id).plan).toBe('# План\n\n1. шаг\n2. второй\n');
    feed(j.result(p2.id, 'User has approved your plan. You can now start coding.', { data: { plan: '# План\n\n1. шаг\n2. второй (как утверждён)\n', isAgent: false, filePath: file } }));
    expect(item<ChatPlanItem>(p2.id)).toMatchObject({ outcome: 'approved', plan: '# План\n\n1. шаг\n2. второй (как утверждён)\n' });
    // sent back in Claude Code's window: its words come as `userFeedback` of the line
    const p3 = j.call('ExitPlanMode', { plan: 'x' });
    feed(p3.line);
    const refused = JSON.parse(j.result(p3.id, "The user doesn't want to proceed with this tool use. To tell you how to proceed, the user said:\nиначе\n\nNote: The user's next message may contain a correction.", { error: true })) as Record<string, unknown>;
    feed(JSON.stringify({ ...refused, userFeedback: 'Доработай план: добавь пункт 2', toolDenialKind: 'user-rejected' }));
    expect(item<ChatPlanItem>(p3.id)).toMatchObject({ outcome: 'rejected', feedback: 'Доработай план: добавь пункт 2' });
  });

  it('a plan: approved (its text from the approval when the input had none), sent back with words or without', () => {
    const j = new Journal();
    const { feed, item } = setup();
    const p = j.call('ExitPlanMode', { plan: '# План\n1. шаг' });
    feed(p.line, j.result(p.id, 'User has approved your plan. You can now start coding.'));
    expect(item<ChatPlanItem>(p.id)).toMatchObject({ kind: 'plan', plan: '# План\n1. шаг', outcome: 'approved' });
    const p2 = j.call('ExitPlanMode', {});
    feed(p2.line, j.result(p2.id, 'User has approved your plan. You can now start coding.\n\n## Approved Plan:\n# Из файла'));
    expect(item<ChatPlanItem>(p2.id)).toMatchObject({ plan: '# Из файла', outcome: 'approved' });
    // the texts of a plan sent back, as Claude Code 2.1.310 wrote them live (fixtures/chat/live/plan-*)
    const note = "\n\nNote: The user's next message may contain a correction or preference. Pay close attention — if they explain what went wrong or how they'd prefer you to work, consider saving that to memory for future sessions.";
    const p3 = j.call('ExitPlanMode', { plan: 'x' });
    feed(p3.line, j.result(p3.id, `The user doesn't want to proceed with this tool use. The tool use was rejected (eg. if it was a file edit, the new_string was NOT written to the file). To tell you how to proceed, the user said:\nДоработай план: добавь пункт 2${note}`, { error: true }));
    expect(item<ChatPlanItem>(p3.id)).toMatchObject({ outcome: 'rejected', feedback: 'Доработай план: добавь пункт 2' });
    const p4 = j.call('ExitPlanMode', { plan: 'x' });
    feed(p4.line, j.result(p4.id, `The user doesn't want to proceed with this tool use. The tool use was rejected (eg. if it was a file edit, the new_string was NOT written to the file). STOP what you are doing and wait for the user to tell you how to proceed.${note}`, { error: true }));
    expect(item<ChatPlanItem>(p4.id)).toMatchObject({ outcome: 'rejected' });
    expect(item<ChatPlanItem>(p4.id)).not.toHaveProperty('feedback');
    const p5 = j.call('ExitPlanMode', { plan: 'x' });
    feed(p5.line, j.result(p5.id, 'PreToolUse:ExitPlanMode hook error: Доработай план: добавь пункт 2', { error: true, data: 'Error: PreToolUse:ExitPlanMode hook error: Доработай план: добавь пункт 2' }));
    expect(item<ChatPlanItem>(p5.id)).toMatchObject({ outcome: 'rejected', feedback: 'Доработай план: добавь пункт 2' });
    const p6 = j.call('ExitPlanMode', { plan: 'x' });
    feed(p6.line, j.result(p6.id, 'Доработай план: добавь пункт 2', { error: true, data: 'Error: Доработай план: добавь пункт 2' }));
    expect(item<ChatPlanItem>(p6.id)).toMatchObject({ outcome: 'rejected', feedback: 'Доработай план: добавь пункт 2' });
    // a refused call: Claude Code's note for Claude is not shown
    const r = j.call('Bash', { command: 'rm -rf x' });
    feed(r.line, j.result(r.id, `The user doesn't want to proceed with this tool use.${note}`, { error: true }));
    expect(item<ChatToolItem>(r.id).result).toBe("The user doesn't want to proceed with this tool use.");
  });

  it('peers: a note in the session; in an agent\'s own view the lead\'s message is its person\'s', () => {
    const j = new Journal();
    const { feed, conv } = setup({ link: link() });
    const idle = JSON.stringify({ type: 'idle_notification', from: 'journal', result: 'Итог' });
    feed(j.userLine(`Another Claude session sent a message:\n<teammate-message teammate_id="journal" color="blue">\n${idle}\n</teammate-message>`));
    feed(j.userLine('Another Claude session sent a message:\n<teammate-message teammate_id="server" summary="Отчёт">\nполный текст\n</teammate-message>'));
    expect(conv.items().map((i) => (i as { text: string }).text)).toEqual(['Агент journal закончил: Итог', 'Сообщение от server: Отчёт']);
    const a = new Journal({ side: true, agentId: 'ajournal-1' });
    const own = setup({ agent: true });
    own.feed(a.userLine('<teammate-message teammate_id="team-lead" summary="Journal to chat model">\nТы — инженер.\n</teammate-message>'), a.text('Читаю'));
    expect(own.conv.items().map((i) => [i.kind, (i as { text: string }).text])).toEqual([
      ['user', 'Ты — инженер.'],
      ['text', 'Читаю'],
    ]);
    const plain = setup({ agent: true });
    plain.feed(a.userLine('Задача агента'), a.text('ok'));
    expect(plain.kinds()).toEqual(['user', 'text']);
  });

  it('a `clear` note between two journals of the chat, the items before stay and keep their ids', () => {
    const j = new Journal();
    const first = setup();
    first.feed(j.human('старый разговор'), j.text('ответ'));
    const next = new Conversation({ cwd: CWD }, first.conv.items());
    next.note('clear:new', 'clear', 'Новый разговор', '2026-10-24T11:00:00.000Z');
    expect(next.items().map((i) => i.kind)).toEqual(['user', 'text', 'note']);
    expect(next.takeOps()).toEqual([{ op: 'put', item: { kind: 'note', id: 'clear:new', at: '2026-10-24T11:00:00.000Z', note: 'clear', text: 'Новый разговор' } }]);
  });
});

describe('live lines of Claude Code 2.1.310 (fixtures/chat/live — the live check of T-053, read only)', () => {
  function live(name: string) {
    const conv = new Conversation({ cwd: CWD });
    for (const line of fs.readFileSync(path.join(CHAT_FIXTURES, 'live', `${name}.jsonl`), 'utf8').split('\n')) {
      const rec = parseLine(line);
      if (rec) conv.feed(rec);
    }
    const items = conv.items();
    return { items, of: <K extends ChatItem['kind']>(kind: K) => items.filter((i): i is Extract<ChatItem, { kind: K }> => i.kind === kind) };
  }

  it('questions: answered by the hook and in the terminal; Esc — declined, and a line that Claude was stopped', () => {
    expect(live('ask-hook-answer').of('question')[0]).toMatchObject({ answers: { 'Какой цвет выбрать?': 'Синий', 'Какие фрукты взять?': 'Яблоко, Слива' } });
    expect(live('ask-terminal').of('question')[0]).toMatchObject({ answers: { 'Какой день?': 'Понедельник' } });
    const esc = live('ask-esc');
    expect(esc.of('question')[0]).toMatchObject({ declined: true });
    expect(esc.of('question')[0]).not.toHaveProperty('answers');
    expect(esc.of('note').map((n) => [n.note, n.text])).toEqual([['interrupted', 'Остановлено']]);
  });

  it('the mode from the first user line, before any `permission-mode` line; then from them', () => {
    const conv = new Conversation({ cwd: CWD });
    const modes: string[] = [];
    for (const line of fs.readFileSync(path.join(CHAT_FIXTURES, 'live', 'plan-pretooluse-allow.jsonl'), 'utf8').split('\n')) {
      const rec = parseLine(line);
      if (!rec) continue;
      conv.feed(rec);
      for (const op of conv.takeOps()) if (op.op === 'meta' && op.mode) modes.push(op.mode);
    }
    expect(modes).toEqual(['plan', 'default']);
  });

  it('plans: approved; sent back in the window, by PreToolUse, by PermissionRequest — each with the person\'s words', () => {
    const allow = live('plan-pretooluse-allow').of('plan');
    expect(allow).toHaveLength(1);
    expect(allow[0]).toMatchObject({ outcome: 'approved' });
    expect(allow[0].plan.startsWith('# План')).toBe(true);
    for (const name of ['plan-terminal-feedback', 'plan-permissionrequest-deny']) expect(live(name).of('plan')[0]).toMatchObject({ outcome: 'rejected', feedback: 'Доработай план: добавь пункт 2' });
    expect(live('plan-pretooluse-deny').of('plan').map((p) => [p.outcome, p.feedback])).toEqual([
      ['rejected', 'Доработай план: добавь пункт 2'],
      ['approved', undefined],
    ]);
  });

  it('pastes come without their wrappers; a command without the model — the command and a quiet Russian line of what it did', () => {
    const paste = live('paste');
    const users = paste.of('user');
    expect(users.every((u) => !u.text.includes('pasted_content'))).toBe(true);
    expect(users[0].text).toBe('Тест вставки lf: ответь одним словом ok.\nвторая строка');
    expect(users.find((u) => u.command)).toMatchObject({ text: '/effort low', command: true });
    expect(paste.of('note').map((n) => [n.note, n.text])).toEqual([['info', 'Глубина размышлений: низкая']]);
  });

  it('a message queued while Claude printed: delivered in its place, nothing left waiting', () => {
    const q = live('queue-paste');
    expect(q.items.map((i) => i.kind)).toEqual(['user', 'text', 'user', 'text']);
    expect(q.items.some((i) => i.id.startsWith('queue:'))).toBe(false);
    expect(q.of('user')[1].text).toBe('Тест очереди: ответь одним словом ok.\nвторая строка');
  });

  it('pictures from the chat (T-064): counted, their marks off; one queued while Claude worked — delivered with its picture', () => {
    const p = live('images');
    expect(p.items.map((i) => i.kind)).toEqual(['user', 'text', 'user', 'text', 'user', 'text']);
    expect(p.of('user').map((u) => [u.text, u.images])).toEqual([
      ['Ответь одним словом: какой основной цвет фона на картинке?', 1],
      ['Перечисли числа от 1 до 60 словами, каждое с новой строки, без вступления.', undefined],
      ['Ещё вопрос: сколько картинок в этом сообщении?', 1],
    ]);
    // Claude Code's own line with the picture's path is no message of the person
    expect(p.items.some((i) => i.kind === 'user' && i.text.startsWith('[Image: source:'))).toBe(false);
    expect(p.items.some((i) => i.id.startsWith('queue:'))).toBe(false);
  });

  it('a picture queued while Claude works and taken mid-turn: delivered in place, nothing left waiting; what Claude told between steps is shown (T-083)', () => {
    const p = live('queue-image');
    expect(p.items.some((i) => i.id.startsWith('queue:'))).toBe(false);
    const user = p.of('user');
    expect(user).toHaveLength(1);
    expect(user[0]).toMatchObject({ images: 1 });
    expect(user[0]).not.toHaveProperty('queued');
    expect(user[0].text).toMatch(/^Вот, например, здесь в обычном чате .* напиши, исправь\.$/s);
    // the journal has it only as a thinking block; the terminal shows it as a message
    const told = p.of('text');
    expect(told.map((t) => t.text)).toEqual(['Изучаю, откуда берётся сообщение «ждёт тебя» при фоновых командах — проверю правило в обработчике, сервер и уведомления на телефон.']);
    expect(p.items.indexOf(told[0])).toBeGreaterThan(p.items.indexOf(user[0]));
  });

  it('a picture queued while Claude works: shown waiting, with its number and without its mark', () => {
    const conv = new Conversation({ cwd: CWD });
    const lines = fs.readFileSync(path.join(CHAT_FIXTURES, 'live', 'images.jsonl'), 'utf8').split('\n');
    const at = lines.findIndex((l) => l.includes('"operation":"enqueue"'));
    for (const line of lines.slice(0, at + 1)) {
      const rec = parseLine(line);
      if (rec) conv.feed(rec);
    }
    expect(conv.items().at(-1)).toMatchObject({ kind: 'user', text: 'Ещё вопрос: сколько картинок в этом сообщении?', images: 1, queued: true });
  });

  it('Esc while a message waited (T-083\'s journal): «Остановлено», and Claude goes on with the message — the note stops nothing', () => {
    const conv = new Conversation({ cwd: CWD });
    for (const line of fs.readFileSync(path.join(CHAT_FIXTURES, 'live', 'esc-queue.jsonl'), 'utf8').split('\n')) {
      const rec = parseLine(line);
      if (rec) conv.feed(rec);
    }
    const note = conv.items().find((i) => i.kind === 'note' && i.note === 'interrupted')!;
    expect(note).toMatchObject({ text: 'Остановлено' });
    expect(conv.goesOnAfter(note.id)).toBe(true);
    expect(conv.items().find((i) => i.kind === 'user')).toMatchObject({ images: 2 });
    expect(conv.items().some((i) => i.id.startsWith('queue:'))).toBe(false);
    // an Esc with nothing in the queue stops Claude
    const plain = new Conversation({ cwd: CWD });
    for (const line of fs.readFileSync(path.join(CHAT_FIXTURES, 'live', 'ask-esc.jsonl'), 'utf8').split('\n')) {
      const rec = parseLine(line);
      if (rec) plain.feed(rec);
    }
    const stop = plain.items().find((i) => i.kind === 'note' && i.note === 'interrupted')!;
    expect(plain.goesOnAfter(stop.id)).toBe(false);
  });

  it('an agent in the background: its row ends with the notification, a line says so', () => {
    const a = live('subagent-background');
    expect(a.of('agent')[0]).toMatchObject({ description: 'Тест ответа Explore', type: 'Explore', background: true, status: 'ok', agent: 'ada00000000001251' });
    expect(a.of('note').map((n) => n.text)).toContain('Агент «Тест ответа Explore» закончил');
  });

  it('T-206: a text of Claude carries the files it names that are on the disk; an agent’s own text — none; no file — no field', () => {
    const asked: Array<[string, string]> = [];
    const files = (text: string, cwd: string) => {
      asked.push([text, cwd]);
      return text.includes('chart.png') ? [{ path: `${cwd}/chart.png`, name: 'chart.png', size: 10, kind: 'image' as const }] : [];
    };
    const conv = new Conversation({ cwd: CWD, files });
    const j = new Journal();
    for (const l of [j.human('сделай график'), j.text('График: `chart.png`'), j.text('Без файлов')]) conv.feed(parseLine(l)!);
    const texts = conv.items().filter((i) => i.kind === 'text');
    expect(texts[0]).toMatchObject({ files: [{ name: 'chart.png', kind: 'image', path: `${CWD}/chart.png` }] });
    expect(texts[1]).not.toHaveProperty('files');
    expect(asked.map(([, cwd]) => cwd)).toEqual([CWD, CWD]);
    const agent = new Conversation({ cwd: CWD, agent: true, files });
    const a = new Journal({ side: true });
    for (const l of [a.userLine('задание'), a.text('Сохранил chart.png')]) agent.feed(parseLine(l)!);
    expect(agent.items().find((i) => i.kind === 'text')).not.toHaveProperty('files');
    expect(asked).toHaveLength(2);
  });

  it('T-221: a SendUserFile call carries the files it sent through to its result; its title — the caption or the names', () => {
    const asked: unknown[] = [];
    const sent = (paths: unknown, cwd: string) => {
      asked.push(paths);
      return (paths as string[]).map((p) => ({ path: `${cwd}/${p}`, name: p, size: 5, kind: p.endsWith('.png') ? ('image' as const) : ('file' as const) }));
    };
    const conv = new Conversation({ cwd: CWD, sent });
    const j = new Journal();
    const a = j.call('SendUserFile', { files: ['dark.png', 'notes.md'], caption: 'Снимки окна\nвторая строка', status: 'normal', display: 'render' });
    const b = j.call('SendUserFile', { files: ['C:\\out\\shot.png'], status: 'proactive' });
    for (const l of [j.human('покажи'), a.line, j.result(a.id, '2 files delivered to user.'), b.line, j.call('Read', { file_path: `${CWD}/x.png` }).line]) conv.feed(parseLine(l)!);
    const tools = conv.items().filter((i): i is ChatToolItem => i.kind === 'tool');
    expect(tools[0]).toMatchObject({ name: 'SendUserFile', title: 'Снимки окна', status: 'ok', files: [{ name: 'dark.png', kind: 'image' }, { name: 'notes.md', kind: 'file' }] });
    expect(tools[1]).toMatchObject({ title: 'shot.png', status: 'running' });
    expect(tools[2]).not.toHaveProperty('files');
    expect(asked).toEqual([['dark.png', 'notes.md'], ['C:\\out\\shot.png']]);
    const agent = new Conversation({ cwd: CWD, agent: true, sent });
    const s = new Journal({ side: true });
    for (const l of [s.userLine('задание'), s.call('SendUserFile', { files: ['dark.png'], status: 'normal' }).line]) agent.feed(parseLine(l)!);
    expect(agent.items().find((i) => i.kind === 'tool')).not.toHaveProperty('files');
    expect(asked).toHaveLength(2);
  });
});

describe('where a rewind cuts (T-212, cutPoint)', () => {
  it('a message taken in between a call and its result: no cut (it would keep the call and drop the message)', () => {
    const j = new Journal();
    const { feed, conv } = setup();
    feed(j.human('сделай'));
    const step = j.answer([{ type: 'tool_use', id: 'toolu_c1', name: 'Bash', input: { command: 'ls' } }]);
    const callLine = j.lastUuid;
    feed(step, j.human('и ещё вот что', { parent: callLine }), j.result('toolu_c1', 'a', { parent: callLine as string }));
    const mid = conv.items().find((i) => i.kind === 'user' && i.text === 'и ещё вот что')!;
    expect(conv.cutPoint(mid.id)).toBeUndefined();
    // the call itself: its step ends with the result
    expect(conv.cutPoint('toolu_c1')).toEqual({ leaf: j.lastUuid });
  });

  it('parallel calls of one answer: a cut at the first keeps them all, up to the last result', () => {
    const j = new Journal();
    const { feed, conv } = setup();
    feed(j.human('прочитай два файла'));
    const step = j.answer([
      { type: 'text', text: 'Читаю оба' },
      { type: 'tool_use', id: 'toolu_p1', name: 'Read', input: { file_path: `${CWD}\a.ts` } },
      { type: 'tool_use', id: 'toolu_p2', name: 'Read', input: { file_path: `${CWD}\b.ts` } },
    ]);
    const [, first, second] = step.map((l) => (JSON.parse(l) as { uuid: string }).uuid);
    feed(step, j.result('toolu_p1', 'a', { parent: first }), j.result('toolu_p2', 'b', { parent: second }));
    const last = j.lastUuid;
    feed(j.text('Готов ответ'));
    expect(conv.cutPoint('toolu_p1')).toEqual({ leaf: last });
    expect(conv.cutPoint(conv.items().find((i) => i.kind === 'text' && i.text === 'Читаю оба')!.id)).toEqual({ leaf: last });
  });

  it('not a place to cut: no such item, a queued message, an item of the journal before /clear', () => {
    const j = new Journal();
    const before = new Conversation({ cwd: CWD });
    for (const l of [j.human('старое'), j.text('Старое')]) before.feed(parseLine(l)!);
    const conv = new Conversation({ cwd: CWD }, before.items());
    const k = new Journal();
    for (const l of [k.human('новое'), k.text('Новое'), k.queue('enqueue', 'потом')]) {
      const rec = parseLine(l);
      if (rec) conv.feed(rec);
    }
    expect(conv.cutPoint('нет такого')).toBeUndefined();
    expect(conv.cutPoint(before.items()[0].id)).toBeUndefined();
    expect(conv.cutPoint(conv.items().find((i) => i.kind === 'user' && i.queued)!.id)).toBeUndefined();
    expect(conv.cutPoint(conv.items().find((i) => i.kind === 'user' && i.text === 'новое')!.id)).toMatchObject({ leaf: null });
  });

  it('the cut drops the items after the leaf only from this journal: the items before /clear stay', () => {
    const j = new Journal();
    const before = new Conversation({ cwd: CWD });
    for (const l of [j.human('старое'), j.text('Старое')]) before.feed(parseLine(l)!);
    const conv = new Conversation({ cwd: CWD }, before.items());
    const k = new Journal();
    for (const l of [k.human('новое'), k.text('Новое'), k.rewound(null)]) conv.feed(parseLine(l)!);
    expect(conv.items().map((i) => i.kind === 'user' || i.kind === 'text' ? i.text : i.id)).toEqual(['старое', 'Старое']);
  });
});
