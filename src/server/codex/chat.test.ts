/**
 * The chat of a session on Codex (T-229): the live recordings of Codex CLI 0.170's app-server (fixtures/codex/*.jsonl,
 * 18.11) replayed into a `CodexChat` — the rows, the agents, the changes the boards get; the history read on start and
 * when the thread changes.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import type { ChatItem, ChatOp, ChatQuestionItem, ChatTextItem, ChatToolItem } from '../../shared/api.js';
import { CodexChat, type CodexHistory } from './chat.js';

interface Line {
  t: number;
  NOTE?: string;
  RESULT?: string;
  params?: any; // eslint-disable-line @typescript-eslint/no-explicit-any
  r?: any; // eslint-disable-line @typescript-eslint/no-explicit-any
}

const FIXTURES = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../fixtures/codex');
const lines = (name: string): Line[] =>
  fs
    .readFileSync(path.join(FIXTURES, name), 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l) as Line);

const rich = lines('rich.jsonl');
const turn1 = lines('turn1.jsonl');
const tui2 = lines('tui2.jsonl');
const start = rich.find((l) => l.RESULT === 'thread/start')!.r.result;
const CWD: string = start.cwd;
const MAIN: string = start.thread.id;
const SUB = 'dddddddd-0000-4000-8000-000000500011';
const SPAWN = 'exec-dddddddd-0000-4000-8000-000000500010';

/** The history of the main thread as the recording read it (`thread/turns/list` newest first → oldest first). */
function recordedHistory(): CodexHistory {
  const turns = (rich.find((l) => l.RESULT === 'turns/list')!.r.result.data as any[]) // eslint-disable-line @typescript-eslint/no-explicit-any
    .map((t) => ({ id: t.id, status: t.status, error: t.error, startedAt: t.startedAt, completedAt: t.completedAt }))
    .reverse();
  const items = (rich.find((l) => l.RESULT === 'items/list')!.r.result.data as any[]).map((e) => ({ turnId: e.turnId, item: e.item })); // eslint-disable-line @typescript-eslint/no-explicit-any
  return { turns, items };
}

/** The subagent's history, as its own notifications of the recording told it (its turn, its items as they ended). */
function subHistory(): CodexHistory {
  const end = rich.find((l) => l.NOTE === 'turn/completed' && l.params.threadId === SUB)!.params.turn;
  const items = rich.filter((l) => l.NOTE === 'item/completed' && l.params.threadId === SUB).map((l) => ({ turnId: l.params.turnId, item: l.params.item }));
  return { turns: [{ id: end.id, status: end.status, error: null, startedAt: end.startedAt, completedAt: end.completedAt }], items };
}

/** The history of turn1's thread from its `thread/read` (Codex 0.154: items without times). */
function turn1History(): { thread: string; h: CodexHistory } {
  const th = turn1.find((l) => l.RESULT === 'thread/read')!.r.result.thread;
  const t = th.turns[0];
  return { thread: th.id, h: { turns: [{ id: t.id, status: t.status, error: null, startedAt: t.startedAt, completedAt: t.completedAt }], items: t.items.map((item: unknown) => ({ turnId: t.id, item })) } };
}

function harness(o: { thread?: string | null; model?: string; history?: (thread: string) => Promise<CodexHistory> } = {}) {
  const batches: ChatOp[][] = [];
  const asked: string[] = [];
  let resets = 0;
  let now = 1794981884000;
  const chat = new CodexChat({
    file: 'codex:s1',
    cwd: CWD,
    onOps: (ops) => batches.push(ops),
    onReset: () => resets++,
    log: () => undefined,
    source: {
      history: (t) => {
        asked.push(t);
        return o.history ? o.history(t) : Promise.resolve({ turns: [], items: [] });
      },
    },
    thread: o.thread === undefined ? MAIN : o.thread,
    ...(o.model && { model: o.model }),
    now: () => now,
    files: () => [],
    sent: () => [],
  });
  const replay = (file: Line[], from = 0, to = file.length) => {
    for (const l of file.slice(from, to)) {
      if (!l.NOTE) continue;
      now = l.t;
      chat.notify(l.NOTE, l.params);
    }
  };
  return { chat, batches, asked, resets: () => resets, replay, ops: () => batches.flat() };
}

describe('the live recording replayed (rich.jsonl)', () => {
  it('lets the server shut down during the first history read without publishing the discarded chat', async () => {
    let loaded!: (history: CodexHistory) => void;
    const h = harness({ history: () => new Promise((resolve) => { loaded = resolve; }) });
    const start = h.chat.start();
    h.chat.stop();
    loaded(recordedHistory());
    await start;
    expect(h.chat.items()).toEqual([]);
    expect(h.ops()).toEqual([]);
    expect(h.asked).toEqual([MAIN]);
  });

  it('the rows of the main thread in order; the subagent’s thread adds none of its own', async () => {
    const h = harness();
    await h.chat.start();
    expect(h.chat.journal()).toBe('ok');
    h.replay(rich);
    const rows = h.chat.items().map((i) => `${i.kind}:${i.id}`);
    expect(rows).toEqual([
      'user:dddddddd-0000-4000-8000-000000500003',
      'text:msg_dddddddddddddddddddddddddddddddddddddddddddd500002',
      'tool:exec-dddddddd-0000-4000-8000-000000500004',
      'text:msg_dddddddddddddddddddddddddddddddddddddddddddd500004',
      'tool:exec-dddddddd-0000-4000-8000-000000500005',
      'tool:exec-dddddddd-0000-4000-8000-000000500006',
      'tool:exec-dddddddd-0000-4000-8000-000000500007',
      'text:msg_dddddddddddddddddddddddddddddddddddddddddddd500005',
      'user:dddddddd-0000-4000-8000-000000500009',
      'text:msg_dddddddddddddddddddddddddddddddddddddddddddd500008',
      `agent:${SPAWN}`,
      'tool:exec-dddddddd-0000-4000-8000-000000500012',
      'text:msg_dddddddddddddddddddddddddddddddddddddddddddd500012',
      'user:dddddddd-0000-4000-8000-000000500017',
      'text:msg_dddddddddddddddddddddddddddddddddddddddddddd500013',
      'user:dddddddd-0000-4000-8000-000000500019',
      'text:msg_dddddddddddddddddddddddddddddddddddddddddddd500015',
      'tool:exec-dddddddd-0000-4000-8000-000000500020',
      // turn/steer: the message given to the turn under way
      'user:dddddddd-0000-4000-8000-000000500021',
      'text:msg_dddddddddddddddddddddddddddddddddddddddddddd500017',
      'user:dddddddd-0000-4000-8000-000000500023',
      'text:msg_dddddddddddddddddddddddddddddddddddddddddddd500019',
      'note:interrupted:dddddddd-0000-4000-8000-000000500022',
      'note:dddddddd-0000-4000-8000-000000500025',
    ]);
    expect(h.chat.items().some((i) => i.kind === 'text' && i.live)).toBe(false);
    const sub = rich.filter((l) => l.params?.threadId === SUB && l.params?.item).map((l) => l.params.item.id as string);
    expect(sub.length).toBeGreaterThan(3);
    for (const id of sub) expect(h.chat.items().find((i) => i.id === id)).toBeUndefined();
    const edit = h.chat.items().find((i) => i.id === 'exec-dddddddd-0000-4000-8000-000000500006') as ChatToolItem;
    expect(edit).toMatchObject({ name: 'Edit', title: 'probe.txt', diff: { removed: 'hello', added: 'world' }, status: 'ok' });
    const read = h.chat.items().find((i) => i.id === 'exec-dddddddd-0000-4000-8000-000000500007') as ChatToolItem;
    expect(read).toMatchObject({ name: 'Read', title: 'probe.txt', detail: 'probe.txt', result: 'world', status: 'ok' });
    const ping = h.chat.items().find((i) => i.id === 'exec-dddddddd-0000-4000-8000-000000500020') as ChatToolItem;
    expect(ping).toMatchObject({ name: 'Bash', title: 'ping -n 8 127.0.0.1', status: 'ok', ms: 7046 });
  });

  it('a text being written: put (live) → append per delta → put of the whole text', async () => {
    const h = harness();
    await h.chat.start();
    h.replay(rich);
    const id = 'msg_dddddddddddddddddddddddddddddddddddddddddddd500002';
    const mine = h.ops().filter((op) => (op.op === 'put' && op.item.id === id) || (op.op === 'append' && op.id === id));
    const deltas = rich.filter((l) => l.NOTE === 'item/agentMessage/delta' && l.params.itemId === id).map((l) => l.params.delta as string);
    expect(mine).toHaveLength(deltas.length + 1);
    expect(mine[0]).toMatchObject({ op: 'put', item: { kind: 'text', id, live: true, text: deltas[0] } });
    expect(mine.slice(1, -1).map((op) => (op.op === 'append' ? op.text : '?'))).toEqual(deltas.slice(1));
    const last = mine.at(-1)!;
    expect(last.op).toBe('put');
    const final = (last as { item: ChatTextItem }).item;
    expect(final.live).toBeUndefined();
    expect(final.text).toBe(deltas.join(''));
    // every batch carries something
    for (const b of h.batches) expect(b.length).toBeGreaterThan(0);
  });

  it('the subagent: its thread’s events make and update the agent; its row follows it', async () => {
    const h = harness();
    await h.chat.start();
    h.replay(rich);
    const agents = h.chat.agents();
    expect(agents).toHaveLength(1);
    expect(agents[0]).toEqual({
      id: SUB,
      tool_use: SPAWN,
      description: 'Run the shell command `echo from-sub` and report its output.',
      type: '',
      state: 'done',
      started: new Date(1794981918679).toISOString(),
      ended: new Date(1794981925707).toISOString(),
      background: true,
      steps: 1,
      last: 'Вывод команды: ```text from-sub ```',
      result: 'Вывод команды:\n\n```text\nfrom-sub\n```',
    });
    const told = h.ops().filter((op): op is Extract<ChatOp, { op: 'agent' }> => op.op === 'agent');
    expect(told[0].agent.state).toBe('running');
    expect(told.at(-1)!.agent).toEqual(agents[0]);
    // it worked: the title of its command was its last line once
    expect(told.some((op) => op.agent.last === 'Команда · echo from-sub')).toBe(true);
    const row = h.chat.items().find((i) => i.id === SPAWN);
    expect(row).toMatchObject({ kind: 'agent', agent: SUB, status: 'ok', background: true });
    const rowOps = h.ops().filter((op) => op.op === 'put' && op.item.id === SPAWN).map((op) => (op as { item: { status: string } }).item.status);
    expect(rowOps[0]).toBe('running');
    expect(rowOps.at(-1)).toBe('ok');
    // the agent's own rows: its task, its words, its command, its answer
    const own = await h.chat.agentItems(SUB);
    expect(own!.map((i) => i.kind)).toEqual(['user', 'text', 'tool', 'text']);
    expect(h.asked).toEqual([MAIN]); // followed from its start: no history read
    expect(await h.chat.agentItems('nope')).toBeNull();
  });

  it('tokens per model: each thread’s cumulative total, an update that did not grow is no answer', async () => {
    const h = harness();
    await h.chat.start();
    h.replay(rich);
    expect(h.chat.model()).toBe('gpt-5.6-luna');
    expect(h.chat.usage()).toEqual({ 'gpt-5.6-luna': { input: 244205 - 231168 + (33334 - 26752), cache_read: 231168 + 26752, cache_write: 0, output: 1195 + 157, requests: 13 + 2 } });
    const metas = h.ops().filter((op): op is Extract<ChatOp, { op: 'meta' }> => op.op === 'meta');
    expect(metas.filter((m) => m.model)).toEqual([{ op: 'meta', model: 'gpt-5.6-luna' }]);
    expect(metas.filter((m) => m.usage).at(-1)!.usage).toEqual(h.chat.usage());
  });

  it('finalText, turnOf, turnAt', async () => {
    const h = harness();
    await h.chat.start();
    h.replay(rich);
    expect(h.chat.finalText('dddddddd-0000-4000-8000-000000500002')).toBe('DONE');
    // the last completed turn with an answer (the compaction's turn after it has none)
    expect(h.chat.finalText()).toBe('PINGED STEERED');
    expect(h.chat.finalText('dddddddd-0000-4000-8000-000000500022')).toBe('');
    // the steered message is in the turn it was given to
    expect(h.chat.turnOf('dddddddd-0000-4000-8000-000000500021')).toBe('dddddddd-0000-4000-8000-000000500018');
    expect(h.chat.turnOf('dddddddd-0000-4000-8000-000000500019')).toBe('dddddddd-0000-4000-8000-000000500018');
    expect(h.chat.turnOf('interrupted:dddddddd-0000-4000-8000-000000500022')).toBe('dddddddd-0000-4000-8000-000000500022');
    expect(h.chat.turnOf('nope')).toBeUndefined();
    // the compaction's turn began last: when its turn/started came
    expect(h.chat.turnAt()).toBe(rich.find((l) => l.NOTE === 'turn/started' && l.params.turn.id === 'dddddddd-0000-4000-8000-000000500024')!.t);
  });

  it('the final answer is known at once, while a history read still holds the rest back', async () => {
    let release!: (h: CodexHistory) => void;
    const h = harness({ history: () => new Promise((r) => (release = r)) });
    const begun = h.chat.start();
    const end = rich.findIndex((l) => l.NOTE === 'turn/completed' && l.params.turn.id === 'dddddddd-0000-4000-8000-000000500002');
    h.replay(rich, 0, end + 1);
    expect(h.chat.items()).toEqual([]);
    expect(h.chat.finalText('dddddddd-0000-4000-8000-000000500002')).toBe('DONE');
    release({ turns: [], items: [] });
    await begun;
    // what waited is the snapshot: no changes were told
    expect(h.batches).toEqual([]);
    expect(h.chat.items()).toHaveLength(8);
  });
});

describe('the history', () => {
  it('no thread yet: wait; the thread named → its history read, the boards get a snapshot', async () => {
    const h = harness({ thread: null, history: (t) => Promise.resolve(t === MAIN ? recordedHistory() : subHistory()) });
    await h.chat.start();
    expect(h.chat.journal()).toBe('wait');
    expect(h.chat.items()).toEqual([]);
    await h.chat.setThread(MAIN, 'gpt-5.6-luna');
    expect(h.resets()).toBe(1);
    expect(h.chat.journal()).toBe('ok');
    expect(h.chat.model()).toBe('gpt-5.6-luna');
    const rows = h.chat.items();
    // the recorded page of thread/items/list ends in turn fe4c3c (its steered message included)
    expect(rows.filter((i) => i.kind === 'user')).toHaveLength(5);
    // the page of the recording ends in turn fe4c3c: the interrupted turn after it has no items — its note comes last
    expect(rows.at(-1)).toMatchObject({ kind: 'note', note: 'interrupted', id: 'interrupted:dddddddd-0000-4000-8000-000000500022' });
    expect(rows.find((i) => i.id === 'exec-dddddddd-0000-4000-8000-000000500020')).toMatchObject({ kind: 'tool', status: 'ok' });
    expect(h.chat.turnOf('dddddddd-0000-4000-8000-000000500017')).toBe('dddddddd-0000-4000-8000-000000500016');
    expect(h.chat.finalText()).toBe('Red');
    // the agent from the lead's calls: its end and its answer as the wait told them, its own thread not read yet
    const [a] = h.chat.agents();
    expect(a).toMatchObject({ id: SUB, tool_use: SPAWN, state: 'done', steps: 0, result: 'Вывод команды:\n\n```text\nfrom-sub\n```', ended: new Date(1794981925707).toISOString() });
    expect(h.asked).toEqual([MAIN]);
    expect(rows.find((i) => i.id === SPAWN)).toMatchObject({ kind: 'agent', agent: SUB, status: 'ok' });
    // asked for: its thread read once, its numbers told
    const own = await h.chat.agentItems(SUB);
    expect(own!.map((i) => i.kind)).toEqual(['user', 'text', 'tool', 'text']);
    expect(h.asked).toEqual([MAIN, SUB]);
    expect(h.chat.agents()[0]).toMatchObject({ steps: 1, state: 'done' });
    expect(h.ops().some((op) => op.op === 'agent' && op.agent.steps === 1)).toBe(true);
    await h.chat.agentItems(SUB);
    expect(h.asked).toEqual([MAIN, SUB]);
  });

  it('another thread after one shown: its rows after a «new conversation» note, the old rows kept', async () => {
    const other = turn1History();
    const h = harness({ history: (t) => Promise.resolve(t === MAIN ? recordedHistory() : other.h) });
    await h.chat.start();
    const before = h.chat.items().length;
    expect(before).toBeGreaterThan(10);
    await h.chat.setThread(other.thread);
    expect(h.resets()).toBe(1);
    const rows = h.chat.items();
    expect(rows[before]).toMatchObject({ kind: 'note', note: 'clear', id: `clear:${other.thread}`, text: 'Новый разговор' });
    // turn1 of Codex 0.154: its empty commentary gives no row, its items no times — the turn's start
    expect(rows.slice(before + 1).map((i) => i.kind)).toEqual(['user', 'tool', 'text']);
    expect(rows.at(-1)).toMatchObject({ text: 'OK', at: new Date(other.h.turns[0].startedAt! * 1000).toISOString() });
    expect(h.chat.turnOf(rows[0].id)).toBeUndefined(); // a row of the thread before: no rewind into it
    expect(h.chat.finalText()).toBe('OK');
  });

  it('a note of a rewind (T-233) stays over the re-read of the revert, put before or during it; another history drops it', async () => {
    let history = recordedHistory();
    const h = harness({ history: () => Promise.resolve(history) });
    await h.chat.start();
    const note: ChatItem = { kind: 'note', id: 'rewind-kept:1', at: '', note: 'info', text: 'Файл a.txt не вернулся' };
    // the rewind's own read done, then the note, then the revert's notification reads the same history once more
    h.chat.noteNow(note);
    expect(h.chat.items().at(-1)).toEqual(note);
    expect(h.ops()).toContainEqual({ op: 'put', item: note });
    h.chat.notify('thread/reverted', { threadId: MAIN });
    await h.chat.readNow();
    expect(h.chat.items().at(-1)).toEqual(note);
    // the note put while that read is under way: the read keeps it
    h.chat.notify('thread/reverted', { threadId: MAIN });
    h.chat.noteNow({ ...note, id: 'rewind-kept:2' });
    await h.chat.readNow();
    expect(h.chat.items().at(-1)?.id).toBe('rewind-kept:2');
    // the history ends on another turn (a new one, another rewind): the note goes
    history = { turns: history.turns.slice(0, -1), items: history.items.filter((e) => e.turnId !== history.turns.at(-1)!.id) };
    await h.chat.setThread(MAIN);
    expect(h.chat.items().some((i) => i.id.startsWith('rewind-kept:'))).toBe(false);
  });

  it('a rewind (thread/reverted) reads the thread anew; a read that fails keeps what is shown', async () => {
    let fail = false;
    const h = harness({ history: () => (fail ? Promise.reject(new Error('нет связи')) : Promise.resolve(recordedHistory())) });
    await h.chat.start();
    const n = h.chat.items().length;
    h.chat.notify('thread/reverted', { threadId: MAIN });
    await h.chat.readNow();
    expect(h.resets()).toBe(1);
    expect(h.chat.items()).toHaveLength(n);
    fail = true;
    await h.chat.setThread(MAIN);
    expect(h.resets()).toBe(2);
    expect(h.chat.items()).toHaveLength(n);
  });

  it('a history that does not read: none, the live rows still come', async () => {
    const h = harness({ history: () => Promise.reject(new Error('нет связи')) });
    await h.chat.start();
    expect(h.chat.journal()).toBe('none');
    const first = rich.findIndex((l) => l.NOTE === 'item/completed' && l.params.item.id === 'msg_dddddddddddddddddddddddddddddddddddddddddddd500002');
    h.replay(rich, 0, first + 1);
    expect(h.chat.items().map((i) => i.kind)).toEqual(['user', 'text']);
  });
});

describe('edges', () => {
  it('a subagent’s events that come before its spawn names its thread wait for it', async () => {
    const h = harness();
    await h.chat.start();
    const spawnDone = rich.findIndex((l) => l.NOTE === 'item/completed' && l.params.item.id === SPAWN);
    const subEnd = rich.findIndex((l) => l.NOTE === 'turn/completed' && l.params.threadId === SUB);
    // the spawn's end told after its thread's whole turn
    const order = [...rich.slice(0, spawnDone), ...rich.slice(spawnDone + 1, subEnd + 1), rich[spawnDone], ...rich.slice(subEnd + 1)];
    h.replay(order);
    expect(h.chat.agents()).toHaveLength(1);
    expect(h.chat.agents()[0]).toMatchObject({ id: SUB, state: 'done', steps: 1 });
    expect(h.chat.usage()!['gpt-5.6-luna'].requests).toBe(15);
  });

  it('threads of no agent (the thread Codex starts to name the conversation) give nothing', async () => {
    const MAIN2 = 'dddddddd-0000-4000-8000-000000500062';
    // a resumed thread: Codex sends no thread/started — the model as `thread/resume` answered it
    const h = harness({ thread: MAIN2, model: 'gpt-5.6-luna' });
    await h.chat.start();
    h.replay(tui2);
    expect(tui2.some((l) => l.NOTE === 'thread/started' && l.params.thread.ephemeral === true)).toBe(true);
    expect(h.chat.items().map((i) => (i.kind === 'user' || i.kind === 'text' ? i.text : i.kind))).toEqual(['Reply with the single word SECOND.', 'SECOND', 'Reply with the single word THIRD.', 'THIRD']);
    expect(h.chat.agents()).toEqual([]);
    // the first update right after the resume tells the thread's total so far: one answer counted for it
    expect(h.chat.usage()).toEqual({ 'gpt-5.6-luna': expect.objectContaining({ requests: 3 }) });
    // without a model known, no tokens are put under a made-up one
    const bare = harness({ thread: MAIN2 });
    await bare.chat.start();
    bare.replay(tui2);
    expect(bare.chat.usage()).toBeUndefined();
  });

  it('a text that ends empty goes; a late delta of an ended text changes nothing', async () => {
    const h = harness({ thread: 'dddddddd-0000-4000-8000-000000500062' });
    await h.chat.start();
    const id = 'msg_dddddddddddddddddddddddddddddddddddddddddddd500054';
    const base = { threadId: 'dddddddd-0000-4000-8000-000000500062', turnId: 'dddddddd-0000-4000-8000-000000500063', itemId: id };
    h.chat.notify('item/agentMessage/delta', { ...base, delta: 'Запускаю' });
    expect(h.chat.items()).toHaveLength(1);
    h.replay(turn1);
    expect(h.chat.items().find((i) => i.id === id)).toBeUndefined();
    expect(h.ops().filter((op) => op.op === 'del').map((op) => (op as { id: string }).id)).toEqual([id]);
    const n = h.batches.length;
    h.chat.notify('item/agentMessage/delta', { ...base, itemId: 'msg_dddddddddddddddddddddddddddddddddddddddddddd500055', delta: 'late' });
    expect(h.batches.length).toBe(n);
    expect(h.chat.items().at(-1)).toMatchObject({ kind: 'text', text: 'OK' });
  });

  it('a question the server holds: a row, kept over a history read while open', async () => {
    const h = harness();
    await h.chat.start();
    const q: ChatQuestionItem = { kind: 'question', id: 'codex-ask:1', at: '2026-11-18T09:00:00.000Z', questions: [{ question: 'Какой цвет?', header: 'Цвет', options: [], multiSelect: false }], ask: 'codex-ask:1' };
    h.chat.putItem(q);
    expect(h.batches.at(-1)).toEqual([{ op: 'put', item: q }]);
    await h.chat.setThread(MAIN);
    expect(h.chat.items().find((i) => i.id === q.id)).toEqual(q);
    const answered: ChatQuestionItem = { ...q, answers: { 'Какой цвет?': 'красный' } };
    delete answered.ask;
    h.chat.putItem(answered);
    await h.chat.setThread(MAIN);
    expect(h.chat.items().find((i) => i.id === q.id)).toBeUndefined();
  });

  it('stopped: nothing more is taken', async () => {
    const h = harness();
    await h.chat.start();
    h.chat.stop();
    h.replay(rich, 0, 60);
    expect(h.chat.items()).toEqual([]);
    expect(h.batches).toEqual([]);
  });
});

/**
 * Codex's agents v2 (codex-cli 0.170, `multi_agent_version: v2`, live 23.11, T-271): a spawn is a `subAgentActivity`
 * item of the spawner's thread — no `spawnAgent` call, no `thread/started` of the agent's thread, its task encrypted —,
 * its end another one (`kind: completed`); the `wait` names no one. The events of the live run «a subagent in the
 * background, the lead does not wait» (ids as recorded; fields the chat does not read left out).
 */
describe('agents v2: subAgentActivity (live 23.11)', () => {
  const LEAD = 'dddddddd-0000-4000-8000-000000500085';
  const AG = 'dddddddd-0000-4000-8000-000000500086';
  const T_LEAD = 'dddddddd-0000-4000-8000-000000500087';
  const T_AG = 'dddddddd-0000-4000-8000-000000500088';
  const CALL = 'call_dddddddddddddddddddddddddd500056';
  const DONE = `subagent-completed-${T_AG}`;
  const CMD = 'exec-dddddddd-0000-4000-8000-000000500089';
  const activity = (kind: string, id: string, at: number, end: boolean) => ({ type: 'subAgentActivity', model: kind === 'started' ? 'gpt-6-luna' : null, reasoningEffort: kind === 'started' ? 'low' : null, id, kind, agentThreadId: AG, agentPath: '/root/bg_55', startedAtMs: at, completedAtMs: end ? at : null });
  const command = (done: boolean) => ({
    type: 'commandExecution',
    id: CMD,
    command: `"C:\\\\Windows\\\\System32\\\\WindowsPowerShell\\\\v1.0\\\\powershell.exe" -Command 'echo BG-START; Start-Sleep -Seconds 40; Write-Output ФОН-55'`,
    cwd: CWD,
    status: done ? 'completed' : 'inProgress',
    commandActions: [{ type: 'unknown', command: 'echo BG-START; Start-Sleep -Seconds 40; Write-Output ФОН-55' }],
    aggregatedOutput: done ? 'BG-START\r\nФОН-55\r\n' : null,
    exitCode: done ? 0 : null,
    durationMs: done ? 40018 : null,
    startedAtMs: 1795452076755,
    completedAtMs: done ? 1795452116773 : null,
  });
  const answer = { type: 'agentMessage', id: 'msg_dddddddddddddddddddddddddddddddddddddddddddd500057', text: 'ФОН-55', phase: 'final_answer', startedAtMs: 1795452117425, completedAtMs: 1795452117546 };
  const lead = (item: unknown) => ({ threadId: LEAD, turnId: T_LEAD, item });
  const own = (item: unknown) => ({ threadId: AG, turnId: T_AG, item });
  /** [time, method, params] in the order the app-server sent them */
  const events: Array<[number, string, unknown]> = [
    [1795452066858, 'turn/started', { threadId: LEAD, turn: { id: T_LEAD, status: 'inProgress', startedAt: 1795452066, completedAt: null } }],
    [1795452072467, 'item/started', lead(activity('started', CALL, 1795452072467, false))],
    [1795452072468, 'item/completed', lead(activity('started', CALL, 1795452072467, true))],
    [1795452072474, 'turn/started', { threadId: AG, turn: { id: T_AG, status: 'inProgress', startedAt: 1795452072, completedAt: null } }],
    [1795452075442, 'item/completed', lead({ type: 'agentMessage', id: 'msg_dddddddddddddddddddddddddddddddddddddddddddd500058', text: 'ЗАПУЩЕН', phase: 'final_answer', startedAtMs: 1795452075291, completedAtMs: 1795452075442 })],
    [1795452075475, 'turn/completed', { threadId: LEAD, turn: { id: T_LEAD, status: 'completed', startedAt: 1795452066, completedAt: 1795452075 } }],
    [1795452076755, 'item/started', own(command(false))],
    [1795452116774, 'item/completed', own(command(true))],
    [1795452117547, 'item/completed', own(answer)],
    [1795452117592, 'item/started', lead(activity('completed', DONE, 1795452117592, false))],
    [1795452117592, 'turn/completed', { threadId: AG, turn: { id: T_AG, status: 'completed', startedAt: 1795452072, completedAt: 1795452117 } }],
    [1795452117593, 'item/completed', lead(activity('completed', DONE, 1795452117592, true))],
  ];
  const at = (method: string, id: string) => events.findIndex(([, m, p]) => m === method && ((p as { item?: { id?: string } }).item?.id === id || (p as { turn?: { id?: string } }).turn?.id === id));

  function run(o: { history?: (thread: string) => Promise<CodexHistory> } = {}) {
    const batches: ChatOp[][] = [];
    const asked: string[] = [];
    let now = events[0][0];
    const chat = new CodexChat({
      file: 'codex:s2',
      cwd: CWD,
      onOps: (ops) => batches.push(ops),
      log: () => undefined,
      source: {
        history: (t) => {
          asked.push(t);
          return o.history ? o.history(t) : Promise.resolve({ turns: [], items: [] });
        },
      },
      thread: LEAD,
      now: () => now,
      files: () => [],
      sent: () => [],
    });
    const replay = (from = 0, to = events.length) => {
      for (const [t, m, p] of events.slice(from, to)) {
        now = t;
        chat.notify(m, p);
      }
    };
    return { chat, asked, replay, ops: () => batches.flat() };
  }

  it('the spawn makes the agent and its row, named by its task; the lead’s turn ends — it works on', async () => {
    const h = run();
    await h.chat.start();
    h.replay(0, at('turn/completed', T_LEAD) + 1);
    expect(h.chat.items().find((i) => i.id === CALL)).toEqual({ kind: 'agent', id: CALL, at: new Date(1795452072467).toISOString(), description: 'bg_55', type: '', background: true, status: 'running', agent: AG });
    expect(h.chat.agents()).toEqual([{ id: AG, tool_use: CALL, description: 'bg_55', type: '', state: 'running', started: new Date(1795452072467).toISOString(), background: true, steps: 0 }]);
    h.replay(at('item/started', CMD), at('item/started', CMD) + 1);
    expect(h.chat.agents()[0]).toMatchObject({ state: 'running', steps: 1, last: 'Команда · echo BG-START; Start-Sleep -Seconds 40; Write-Output ФОН-55' });
  });

  it('its end: done with its answer and steps, the row follows; the end activity shows no row; its own rows without a read', async () => {
    const h = run();
    await h.chat.start();
    h.replay();
    expect(h.chat.agents()).toEqual([
      {
        id: AG,
        tool_use: CALL,
        description: 'bg_55',
        type: '',
        state: 'done',
        started: new Date(1795452072467).toISOString(),
        ended: new Date(1795452117592).toISOString(),
        background: true,
        steps: 1,
        last: 'ФОН-55',
        result: 'ФОН-55',
      },
    ]);
    expect(h.chat.items().map((i) => `${i.kind}:${i.id}`)).toEqual([`agent:${CALL}`, 'text:msg_dddddddddddddddddddddddddddddddddddddddddddd500058']);
    expect(h.chat.items()[0]).toMatchObject({ status: 'ok' });
    const told = h.ops().filter((op): op is Extract<ChatOp, { op: 'agent' }> => op.op === 'agent');
    expect(told[0].agent.state).toBe('running');
    expect(told.at(-1)!.agent).toEqual(h.chat.agents()[0]);
    expect((await h.chat.agentItems(AG))!.map((i) => `${i.kind}:${i.id}`)).toEqual([`tool:${CMD}`, `text:${answer.id}`]);
    expect(h.asked).toEqual([LEAD]);
  });

  it('read from the history (the chat opened after): the agent from the lead’s items, its thread read at once for its answer', async () => {
    const leadItems = events.filter(([, m, p]) => m === 'item/completed' && (p as { threadId: string }).threadId === LEAD).map(([, , p]) => ({ turnId: T_LEAD, item: (p as { item: unknown }).item }));
    const h = run({
      history: async (t) =>
        t === LEAD
          ? { turns: [{ id: T_LEAD, status: 'completed', startedAt: 1795452066, completedAt: 1795452075 }], items: leadItems }
          : { turns: [{ id: T_AG, status: 'completed', startedAt: 1795452072, completedAt: 1795452117 }], items: [{ turnId: T_AG, item: command(true) }, { turnId: T_AG, item: answer }] },
    });
    await h.chat.start();
    await new Promise((r) => setImmediate(r));
    expect(h.asked).toEqual([LEAD, AG]);
    expect(h.chat.agents()[0]).toMatchObject({ id: AG, description: 'bg_55', state: 'done', steps: 1, result: 'ФОН-55', ended: new Date(1795452117592).toISOString() });
    expect(h.chat.items().find((i) => i.id === CALL)).toMatchObject({ kind: 'agent', agent: AG, status: 'ok' });
    await h.chat.agentItems(AG);
    expect(h.asked).toEqual([LEAD, AG]);
  });

  it('a new task to an ended agent (followup_task → `interacted`, live 23.11): a message row, the agent at work again, then its new answer', async () => {
    const h = run();
    await h.chat.start();
    h.replay();
    const T2 = 'dddddddd-0000-4000-8000-000000500090';
    h.chat.notify('item/completed', lead({ ...activity('interacted', 'call_dddddddddddddddddddddddddd500059', 1795452653553, true), model: null, reasoningEffort: null }));
    expect(h.chat.items().find((i) => i.id === 'call_dddddddddddddddddddddddddd500059')).toMatchObject({ kind: 'tool', name: 'SendMessage', title: 'bg_55', status: 'ok' });
    expect(h.chat.agents()[0]).toMatchObject({ state: 'running' });
    expect(h.chat.agents()[0].ended).toBeUndefined();
    expect(h.chat.items().find((i) => i.id === CALL)).toMatchObject({ status: 'running' });
    h.chat.notify('turn/started', { threadId: AG, turn: { id: T2, status: 'inProgress', startedAt: 1795452653, completedAt: null } });
    h.chat.notify('item/completed', { threadId: AG, turnId: T2, item: { ...answer, id: 'msg_second', text: 'ВТОРОЙ-2', startedAtMs: 1795452656500, completedAtMs: 1795452656700 } });
    h.chat.notify('item/completed', lead(activity('completed', `subagent-completed-${T2}`, 1795452656744, true)));
    h.chat.notify('turn/completed', { threadId: AG, turn: { id: T2, status: 'completed', startedAt: 1795452653, completedAt: 1795452656 } });
    expect(h.chat.agents()[0]).toMatchObject({ state: 'done', result: 'ВТОРОЙ-2', ended: new Date(1795452656744).toISOString() });
    expect(h.chat.items().find((i) => i.id === CALL)).toMatchObject({ status: 'ok' });
  });

  it('a spawn told twice — a spawnAgent call and the started activity of the same agent — is one agent, one row', async () => {
    const h = run();
    await h.chat.start();
    h.chat.notify('item/completed', lead({ type: 'collabAgentToolCall', id: 'exec-spawn', tool: 'spawnAgent', status: 'completed', senderThreadId: LEAD, receiverThreadIds: [AG], prompt: 'Подожди 40 секунд', agentsStates: { [AG]: { status: 'pendingInit', message: null } }, startedAtMs: 1795452072000, completedAtMs: 1795452072400 }));
    h.replay(1, 3);
    expect(h.chat.agents()).toHaveLength(1);
    expect(h.chat.agents()[0]).toMatchObject({ tool_use: 'exec-spawn', description: 'Подожди 40 секунд' });
    expect(h.chat.items().filter((i) => i.kind === 'agent').map((i) => i.id)).toEqual(['exec-spawn']);
  });

  it('a nested agent: the spawn on its spawner’s thread — its parent', async () => {
    const h = run();
    await h.chat.start();
    h.replay(0, at('turn/started', T_AG) + 1);
    const INNER = 'dddddddd-0000-4000-8000-000000500091';
    h.chat.notify('item/completed', own({ type: 'subAgentActivity', model: 'gpt-6-luna', reasoningEffort: 'low', id: 'call_inner', kind: 'started', agentThreadId: INNER, agentPath: '/root/bg_55/inner', startedAtMs: 1795452080000, completedAtMs: 1795452080000 }));
    expect(h.chat.agents().find((a) => a.id === INNER)).toMatchObject({ description: 'inner', state: 'running', parent: AG });
    // a step of its spawner: the row in the spawner's own rows
    expect(h.chat.agents().find((a) => a.id === AG)).toMatchObject({ steps: 1, last: 'Агент · inner' });
    expect((await h.chat.agentItems(AG))!.find((i) => i.id === 'call_inner')).toMatchObject({ kind: 'agent', agent: INNER, description: 'inner', status: 'running' });
    // not a row of the lead's
    expect(h.chat.items().some((i) => i.id === 'call_inner')).toBe(false);
  });
});

describe('a turn stopped while a command runs (live 18.11)', () => {
  it('its call that never completed is no longer running in the chat', async () => {
    const h = harness();
    await h.chat.start();
    const turn = { id: 'turn-esc', status: 'inProgress' };
    h.chat.notify('turn/started', { threadId: MAIN, turn });
    h.chat.notify('item/started', { threadId: MAIN, turnId: 'turn-esc', item: { type: 'commandExecution', id: 'exec-ping', command: 'ping -n 40 127.0.0.1', commandActions: [{ type: 'unknown', command: 'ping -n 40 127.0.0.1' }], cwd: CWD, status: 'inProgress', aggregatedOutput: null, exitCode: null, durationMs: null } });
    expect(h.chat.items().find((i) => i.id === 'exec-ping')).toMatchObject({ kind: 'tool', status: 'running' });
    h.chat.notify('turn/completed', { threadId: MAIN, turn: { id: 'turn-esc', status: 'interrupted', error: null } });
    expect(h.chat.items().find((i) => i.id === 'exec-ping')).toMatchObject({ kind: 'tool', status: 'error' });
    expect(h.chat.items().at(-1)).toMatchObject({ kind: 'note', note: 'interrupted' });
  });
});

describe('the tokens by the model they were spent on (review of T-229)', () => {
  it('after a change of model the tokens spent before stay the old one', async () => {
    const h = harness({ model: 'gpt-a' });
    await h.chat.start();
    h.chat.notify('thread/tokenUsage/updated', { threadId: MAIN, turnId: 't1', tokenUsage: { total: { totalTokens: 100, inputTokens: 80, cachedInputTokens: 20, outputTokens: 20 } } });
    h.chat.notify('thread/settings/updated', { threadId: MAIN, threadSettings: { model: 'gpt-b' } });
    h.chat.notify('thread/tokenUsage/updated', { threadId: MAIN, turnId: 't2', tokenUsage: { total: { totalTokens: 160, inputTokens: 120, cachedInputTokens: 30, outputTokens: 40 } } });
    // the same total told again (a stop, a compaction) adds nothing
    h.chat.notify('thread/tokenUsage/updated', { threadId: MAIN, turnId: 't2', tokenUsage: { total: { totalTokens: 160, inputTokens: 120, cachedInputTokens: 30, outputTokens: 40 } } });
    expect(h.chat.usage()).toEqual({
      'gpt-a': { input: 60, output: 20, cache_read: 20, cache_write: 0, requests: 1 },
      'gpt-b': { input: 30, output: 20, cache_read: 10, cache_write: 0, requests: 1 },
    });
  });
});

describe('item-level rewind planning, pruning, and same-turn noteNow anchor (T-326)', () => {
  it('rewindPlan distinguishes first user, steer user, mid-turn items, multi-file fileChange, plan, agent, question, in-turn compaction, last-of-turn fast path, noop, and non-rewindable items', async () => {
    const t1 = 't-1';
    const t2 = 't-2';
    const t3 = 't-3';
    const history: CodexHistory = {
      turns: [
        { id: t1, status: 'completed', startedAt: 100, completedAt: 110 },
        { id: t2, status: 'completed', startedAt: 200, completedAt: 260 },
        { id: t3, status: 'completed', startedAt: 300, completedAt: 310 },
      ],
      items: [
        { turnId: t1, item: { type: 'userMessage', id: 'u1', content: [{ type: 'text', text: 'first' }] } },
        { turnId: t1, item: { type: 'agentMessage', id: 'm1', text: 'answer 1', phase: 'final_answer' } },
        // Turn 2: user -> multi-file fileChange -> tool -> steer user -> plan -> agent -> in-turn compaction -> final text
        { turnId: t2, item: { type: 'userMessage', id: 'u2', content: [{ type: 'text', text: 'second' }] } },
        {
          turnId: t2,
          item: {
            type: 'fileChange',
            id: 'fc2',
            status: 'completed',
            changes: [
              { path: path.join(CWD, 'a.txt'), kind: { type: 'add' }, diff: 'one' },
              { path: path.join(CWD, 'b.txt'), kind: { type: 'add' }, diff: 'two' },
            ],
          },
        },
        { turnId: t2, item: { type: 'commandExecution', id: 'cmd2', command: 'echo ok', status: 'completed', commandActions: [{ type: 'unknown', command: 'echo ok' }], exitCode: 0 } },
        { turnId: t2, item: { type: 'userMessage', id: 'u2_steer', content: [{ type: 'text', text: 'steer!' }] } },
        { turnId: t2, item: { type: 'plan', id: 'plan2', text: '1. Plan' } },
        { turnId: t2, item: { type: 'subAgentActivity', id: 'ag2', kind: 'started', agentThreadId: 'sub-2', agentPath: '/root/worker' } },
        { turnId: t2, item: { type: 'contextCompaction', id: 'cmp2' } },
        { turnId: t2, item: { type: 'agentMessage', id: 'm2', text: 'answer 2', phase: 'final_answer' } },
        // Turn 3 (last turn)
        { turnId: t3, item: { type: 'userMessage', id: 'u3', content: [{ type: 'text', text: 'third' }] } },
        { turnId: t3, item: { type: 'agentMessage', id: 'm3', text: 'answer 3', phase: 'final_answer' } },
      ],
    };

    const h = harness({ history: () => Promise.resolve(history) });
    await h.chat.start();

    // Answered foreign question anchored to turn 2
    const q: ChatQuestionItem = {
      kind: 'question',
      id: 'call_q2',
      at: '2026-12-18T12:00:00.000Z',
      questions: [{ question: 'Proceed?', header: 'Step', options: [], multiSelect: false }],
      answers: { 'Proceed?': 'yes' },
    };
    h.chat.putItem(q, t2);
    // Queued user message & live text (not rewindable)
    h.chat.putItem({ kind: 'user', id: 'q-user', at: '2026-12-18T12:01:00.000Z', text: 'queued', queued: true });
    h.chat.notify('item/agentMessage/delta', { threadId: MAIN, turnId: t3, itemId: 'live-msg', delta: 'typing…' });

    // First user message of turn → fast-path before-turn
    expect(h.chat.rewindPlan('u1')).toEqual({ ok: true, mode: 'before-turn', turnId: t1, beforeTurnId: t1, rawId: 'u1', isUser: true });
    expect(h.chat.isSteerUser('u1')).toBe(false);
    expect(h.chat.rewindPlan('u2')).toEqual({ ok: true, mode: 'before-turn', turnId: t2, beforeTurnId: t2, rawId: 'u2', isUser: true });
    expect(h.chat.isSteerUser('u2')).toBe(false);

    // Final item of completed non-last turn → fast-path before-turn of next turn
    expect(h.chat.rewindPlan('m1')).toEqual({ ok: true, mode: 'before-turn', turnId: t1, beforeTurnId: t2, rawId: 'm1', isUser: false });

    // Steer user message inside turn 2 → mid-turn before-user
    expect(h.chat.rewindPlan('u2_steer')).toEqual({ ok: true, mode: 'before-user', turnId: t2, rawId: 'u2_steer', isUser: true });
    expect(h.chat.isSteerUser('u2_steer')).toBe(true);

    // Multi-file fileChange rows normalize to rawId `fc2`
    expect(h.chat.rewindPlan('fc2:0')).toEqual({ ok: true, mode: 'through-item', turnId: t2, rawId: 'fc2', isUser: false });
    expect(h.chat.rewindPlan('fc2:1')).toEqual({ ok: true, mode: 'through-item', turnId: t2, rawId: 'fc2', isUser: false });
    expect(h.chat.rewindPlan('cmd2')).toEqual({ ok: true, mode: 'through-item', turnId: t2, rawId: 'cmd2', isUser: false });
    expect(h.chat.rewindPlan('plan2')).toEqual({ ok: true, mode: 'through-item', turnId: t2, rawId: 'plan2', isUser: false });
    // Agent item before in-turn compaction stays through-item (compaction note follows in same turn)
    expect(h.chat.rewindPlan('ag2')).toEqual({ ok: true, mode: 'through-item', turnId: t2, rawId: 'ag2', isUser: false });
    // Answered foreign question → through-item (never fast-pathed as end-of-turn)
    expect(h.chat.rewindPlan('call_q2')).toEqual({ ok: true, mode: 'through-item', turnId: t2, rawId: 'call_q2', isUser: false });

    // Non-rewindable items
    expect(h.chat.rewindPlan('cmp2')).toEqual({ ok: false, reason: 'not-here' });
    expect(h.chat.rewindPlan('q-user')).toEqual({ ok: false, reason: 'not-here' });
    expect(h.chat.rewindPlan('live-msg')).toEqual({ ok: false, reason: 'not-here' });
    expect(h.chat.rewindPlan('missing-id')).toEqual({ ok: false, reason: 'gone' });

    // Complete live-msg so m3 is the final item of last turn -> noop (check fresh chat without live-msg)
    const h2 = harness({ history: () => Promise.resolve(history) });
    await h2.chat.start();
    expect(h2.chat.rewindPlan('m3')).toEqual({ ok: true, mode: 'noop', turnId: t3, rawId: 'm3', isUser: false });
  });

  it('load() prunes rewound agents (keeping live + nested descendants), stale turnInfo, and dropped foreign questions; same-turn rewind drops old noteNow', async () => {
    const t1 = 't-1';
    const t2 = 't-2';
    let history: CodexHistory = {
      turns: [
        { id: t1, status: 'completed', startedAt: 100, completedAt: 110 },
        { id: t2, status: 'completed', startedAt: 200, completedAt: 250 },
      ],
      items: [
        { turnId: t1, item: { type: 'userMessage', id: 'u1', content: [{ type: 'text', text: 'one' }] } },
        { turnId: t1, item: { type: 'subAgentActivity', id: 'spawn-keep', kind: 'started', agentThreadId: 'sub-keep', agentPath: '/root/keep' } },
        { turnId: t1, item: { type: 'agentMessage', id: 'm1', text: 'kept answer', phase: 'final_answer' } },
        { turnId: t2, item: { type: 'userMessage', id: 'u2', content: [{ type: 'text', text: 'two' }] } },
        { turnId: t2, item: { type: 'subAgentActivity', id: 'spawn-drop', kind: 'started', agentThreadId: 'sub-drop', agentPath: '/root/drop' } },
        { turnId: t2, item: { type: 'agentMessage', id: 'm2a', text: 'mid', phase: 'commentary' } },
        { turnId: t2, item: { type: 'agentMessage', id: 'm2b', text: 'dropped answer', phase: 'final_answer' } },
      ],
    };

    const h = harness({
      history: (t) => (t === MAIN ? Promise.resolve(history) : Promise.resolve({ turns: [], items: [] })),
    });
    await h.chat.start();
    // Nested child agent under sub-keep should survive when sub-drop is pruned
    h.chat.notify('item/completed', {
      threadId: 'sub-keep',
      turnId: 'sub-t1',
      item: { type: 'subAgentActivity', id: 'spawn-nested', kind: 'started', agentThreadId: 'sub-nested', agentPath: '/root/keep/nested' },
    });
    // Answered question inside turn 2
    h.chat.putItem({ kind: 'question', id: 'q-mid', at: '', questions: [{ question: 'Q?', header: 'Q', options: [], multiSelect: false }], answers: { 'Q?': 'A' } }, t2);
    expect(h.chat.agents().map((a) => a.id).sort()).toEqual(['sub-drop', 'sub-keep', 'sub-nested']);
    expect(h.chat.finalText()).toBe('dropped answer');

    // First mid-turn rewind inside turn 2: drops m2b + spawn-drop + q-mid, keeps m2a
    history = {
      turns: history.turns,
      items: history.items.filter((e) => !['spawn-drop', 'm2b'].includes((e.item as { id: string }).id)),
    };
    h.chat.pruneRewind(new Set(['u1', 'spawn-keep', 'm1', 'u2', 'm2a']));
    await h.chat.setThread(MAIN);
    expect(h.chat.agents().map((a) => a.id).sort()).toEqual(['sub-keep', 'sub-nested']);
    expect(h.chat.items().some((i) => i.id === 'q-mid')).toBe(false);

    // Put a kept-files note after the first mid-turn rewind in turn 2
    const note: ChatItem = { kind: 'note', id: 'rewind-kept:mid', at: '', note: 'info', text: 'Файл x.txt не вернулся' };
    h.chat.noteNow(note);
    expect(h.chat.items().at(-1)).toEqual(note);

    // Second mid-turn rewind in the SAME turn 2 (drops m2a too; tailTurn is still t2, tailItem changes to u2!)
    history = {
      turns: history.turns,
      items: history.items.filter((e) => (e.item as { id: string }).id !== 'm2a'),
    };
    await h.chat.setThread(MAIN);
    expect(h.chat.items().some((i) => i.id === 'rewind-kept:mid')).toBe(false);

    // Rewind out of turn 2 completely: turnInfo for t2 disappears, finalText falls back to t1
    history = {
      turns: [history.turns[0]],
      items: history.items.filter((e) => e.turnId === t1),
    };
    await h.chat.setThread(MAIN);
    expect(h.chat.finalText()).toBe('kept answer');
  });

  it('V1, V4, V5: reloadThread reports failures, preserves answered question position, clears mid-turn cut finalText, and marks surviving running agents stopped', async () => {
    const t1 = 't-1';
    const t2 = 't-2';
    let failRead = false;
    let history: CodexHistory = {
      turns: [
        { id: t1, status: 'completed', startedAt: 100, completedAt: 110 },
        { id: t2, status: 'completed', startedAt: 200, completedAt: 260 },
      ],
      items: [
        { turnId: t1, item: { type: 'userMessage', id: 'u1', content: [{ type: 'text', text: 'one' }] } },
        { turnId: t1, item: { type: 'subAgentActivity', id: 'spawn-bg', kind: 'started', agentThreadId: 'sub-bg', agentPath: '/root/bg' } },
        { turnId: t1, item: { type: 'agentMessage', id: 'm1', text: 'ALPHA', phase: 'final_answer' } },
      ],
    };
    const h = harness({
      history: (t) => {
        if (t !== MAIN) return Promise.resolve({ turns: [], items: [] });
        return failRead ? Promise.reject(new Error('read failed')) : Promise.resolve(history);
      },
    });
    await h.chat.start();
    // Turn 2 starts: user -> answered question -> file edit -> final answer GAMMA
    h.chat.notify('turn/started', { threadId: MAIN, turn: { id: t2, status: 'inProgress', startedAt: 200 } });
    h.chat.notify('item/completed', { threadId: MAIN, turnId: t2, item: { type: 'userMessage', id: 'u2', content: [{ type: 'text', text: 'two' }] } });
    h.chat.putItem({ kind: 'question', id: 'q-pos', at: '', questions: [{ question: 'Pick?', header: 'Pick', options: [], multiSelect: false }], answers: { 'Pick?': 'A' } }, t2);
    h.chat.notify('item/completed', { threadId: MAIN, turnId: t2, item: { type: 'fileChange', id: 'fc2', status: 'completed', changes: [{ path: path.join(CWD, 'x.txt'), kind: { type: 'add' }, diff: 'x' }] } });
    h.chat.notify('item/completed', { threadId: MAIN, turnId: t2, item: { type: 'agentMessage', id: 'm2', text: 'GAMMA', phase: 'final_answer' } });
    h.chat.notify('turn/completed', { threadId: MAIN, turn: { id: t2, status: 'completed', startedAt: 200, completedAt: 260 } });
    expect(h.chat.finalText()).toBe('GAMMA');

    // V4: after reloadThread, answered question `q-pos` stays right between `u2` and `fc2` (NOT pushed to end after `m2`)!
    history = {
      turns: history.turns,
      items: [
        ...history.items,
        { turnId: t2, item: { type: 'userMessage', id: 'u2', content: [{ type: 'text', text: 'two' }] } },
        { turnId: t2, item: { type: 'fileChange', id: 'fc2', status: 'completed', changes: [{ path: path.join(CWD, 'x.txt'), kind: { type: 'add' }, diff: 'x' }] } },
        { turnId: t2, item: { type: 'agentMessage', id: 'm2', text: 'GAMMA', phase: 'final_answer' } },
      ],
    };
    expect(await h.chat.reloadThread(MAIN)).toBe(true);
    expect(h.chat.items().map((i) => i.id)).toEqual(['u1', 'spawn-bg', 'm1', 'u2', 'q-pos', 'fc2', 'm2']);

    // V1: failed history reload returns false
    failRead = true;
    expect(await h.chat.reloadThread(MAIN)).toBe(false);
    failRead = false;

    // V1 race: `thread/reverted` superseding an in-flight `reloadThread` awaits the superseding read's true result!
    const racing = h.chat.reloadThread(MAIN);
    h.chat.notify('thread/reverted', { threadId: MAIN });
    expect(await racing).toBe(true);

    // V5: mid-turn cut drops `fc2` and `m2` (GAMMA) inside t2 while keeping `u2` & `q-pos`, AND restarts app-server:
    // finalText() must drop stale GAMMA (falling back to ALPHA), and running agent `sub-bg` becomes `stopped`!
    history = {
      turns: history.turns,
      items: history.items.filter((e) => !['fc2', 'm2'].includes((e.item as { id: string }).id)),
    };
    h.chat.pruneRewind(new Set(['u1', 'spawn-bg', 'm1', 'u2', 'q-pos']), { stopRunningAgents: true });
    expect(await h.chat.reloadThread(MAIN)).toBe(true);
    expect(h.chat.finalText()).toBe('ALPHA');
    expect(h.chat.agents().find((a) => a.id === 'sub-bg')?.state).toBe('stopped');
    expect(h.chat.items().find((i) => i.id === 'spawn-bg')).toMatchObject({ kind: 'agent', status: 'error' });
  });

  it('ВР1, ВР6, ВР7, ВР9: reloadThread verifies droppedIds with retry, preserves 3 same-anchor questions in order, rebuilds subagent state without leaked wait result, and orders equal-startedAt turns chronologically', async () => {
    const t1 = 't-1';
    const t2 = 't-2';
    const ag = 'sub-vr7';

    // ВР9: two turns with IDENTICAL `startedAt: 100` delivered newest-first `[t2, t1]` stay chronological `[t1, t2]`!
    let reads = 0;
    let history: CodexHistory = {
      turns: [
        { id: t2, status: 'completed', startedAt: 100, completedAt: 100 },
        { id: t1, status: 'completed', startedAt: 100, completedAt: 100 },
      ],
      items: [
        { turnId: t1, item: { type: 'userMessage', id: 'u1', content: [{ type: 'text', text: 'first' }] } },
        {
          turnId: t1,
          item: {
            type: 'collabAgentToolCall',
            id: 'spawn-1',
            tool: 'spawnAgent',
            status: 'completed',
            senderThreadId: MAIN,
            receiverThreadIds: [ag],
            prompt: 'Inspect module',
            startedAtMs: 1000,
            completedAtMs: 1100,
          },
        },
        {
          turnId: t1,
          item: {
            type: 'collabAgentToolCall',
            id: 'wait-1',
            tool: 'wait',
            status: 'completed',
            senderThreadId: MAIN,
            receiverThreadIds: [ag],
            agentsStates: { [ag]: { status: 'completed', message: 'GONE_SECRET' } },
            startedAtMs: 1200,
            completedAtMs: 2000,
          },
        },
        { turnId: t1, item: { type: 'agentMessage', id: 'm1', text: 'GONE_FINAL', phase: 'final_answer' } },
        { turnId: t2, item: { type: 'userMessage', id: 'u2', content: [{ type: 'text', text: 'second' }] } },
        { turnId: t2, item: { type: 'agentMessage', id: 'm2', text: 'mid', phase: 'commentary' } },
        { turnId: t2, item: { type: 'fileChange', id: 'fc2', status: 'completed', changes: [{ path: path.join(CWD, 'f.txt'), kind: { type: 'add' }, diff: 'x' }] } },
      ],
    };

    const h = harness({
      history: (t) => {
        if (t !== MAIN) return Promise.resolve({ turns: [], items: [] });
        reads++;
        return Promise.resolve(history);
      },
    });
    await h.chat.start();
    // ВР9: u1 (turn 1) MUST come BEFORE u2 (turn 2) despite identical `startedAt: 100`!
    expect(h.chat.items().map((i) => i.id)).toEqual(['u1', 'spawn-1', 'wait-1', 'm1', 'u2', 'm2', 'fc2']);
    expect(h.chat.agents().find((a) => a.id === ag)).toMatchObject({ state: 'done', result: 'GONE_SECRET' });

    // ВР6: add 3 consecutive questions anchored after `m2` (and update q1 AFTER q2 & q3!) -> reload keeps `q1 -> q2 -> q3`!
    const mkQ = (id: string, text: string, ans?: string): ChatItem => ({
      kind: 'question',
      id,
      at: '',
      questions: [{ question: text, header: id, options: [], multiSelect: false }],
      ...(ans ? { answers: { [text]: ans } } : { ask: `ask-${id}` }),
    });
    // Simulate live order: u2 -> m2 -> q1 -> q2 -> q3 -> fc2
    // Start with history up to m2, put q1/q2/q3, then reload with fc2 added after m2!
    history = {
      turns: history.turns,
      items: history.items.filter((e) => (e.item as { id: string }).id !== 'fc2'),
    };
    await h.chat.reloadThread(MAIN);
    h.chat.putItem(mkQ('q1', 'Q1?'), t2);
    h.chat.putItem(mkQ('q2', 'Q2?', 'A2'), t2);
    h.chat.putItem(mkQ('q3', 'Q3?', 'A3'), t2);
    // Answer q1 AFTER q2 & q3 were inserted — must NOT jump q1 behind q3!
    h.chat.putItem(mkQ('q1', 'Q1?', 'A1'), t2);
    history = {
      turns: history.turns,
      items: [...history.items, { turnId: t2, item: { type: 'fileChange', id: 'fc2', status: 'completed', changes: [{ path: path.join(CWD, 'f.txt'), kind: { type: 'add' }, diff: 'x' }] } }],
    };
    await h.chat.reloadThread(MAIN);
    expect(h.chat.items().map((i) => i.id)).toEqual(['u1', 'spawn-1', 'wait-1', 'm1', 'u2', 'm2', 'q1', 'q2', 'q3', 'fc2']);

    // ВР1: reloadThread rejects when dropped items remain stale across both attempts, and succeeds when retry clears them!
    const beforeStale = reads;
    expect(await h.chat.reloadThread(MAIN, undefined, { droppedIds: new Set(['fc2']) })).toBe(false);
    expect(reads - beforeStale).toBe(2); // initial + 1 retry!

    // ВР7: rewind to `spawn-1` drops `wait-1` (`GONE_SECRET`) and `m1` (`GONE_FINAL`) and Turn 2!
    let attempt = 0;
    const staleSnap = history;
    const cutHistory: CodexHistory = {
      turns: [{ id: t1, status: 'completed', startedAt: 100, completedAt: 100 }],
      items: history.items.filter((e) => ['u1', 'spawn-1'].includes((e.item as { id: string }).id)),
    };
    // Simulate first read returning stale, second (retry) returning cutHistory (verifies ВР1 retry + ВР7 rebuild!)
    const origSrc = (h.chat as unknown as { o: { source: { history: (t: string) => Promise<CodexHistory> } } }).o.source;
    origSrc.history = (t) => {
      if (t !== MAIN) return Promise.resolve({ turns: [], items: [] });
      attempt++;
      return Promise.resolve(attempt === 1 ? staleSnap : cutHistory);
    };
    h.chat.pruneRewind(new Set(['u1', 'spawn-1']), { stopRunningAgents: true });
    expect(await h.chat.reloadThread(MAIN, undefined, { droppedIds: new Set(['wait-1', 'm1', 'fc2']) })).toBe(true);
    expect(attempt).toBe(2);
    // Agent `ag` MUST NOT retain stale `told: 'GONE_SECRET'`, `state: 'done'`, or `status: 'ok'`!
    const rebuilt = h.chat.agents().find((a) => a.id === ag);
    expect(rebuilt).toBeDefined();
    expect(rebuilt!.state).toBe('stopped');
    expect(rebuilt!.result).toBeUndefined();
    expect(h.chat.items().find((i) => i.id === 'spawn-1')).toMatchObject({ kind: 'agent', agent: ag, status: 'error' });
  });
});

describe('T-353: async quick questions in live events and history', () => {
  it('renders structured async questions immediately on item/started, preserves across reload, and parses terminal replies', async () => {
    const qItem = {
      type: 'agentMessage',
      id: 'msg_async_live',
      delivery: 'async',
      text: 'Проверять на телефоне?\n- Да, на телефоне и ПК\n- Только на ПК',
      questions: [{ title: 'Проверять на телефоне?', options: ['Да, на телефоне и ПК', 'Только на ПК'] }],
    };
    const replyText =
      '<send_user_message_question_reply>[{"answer":"Да, на телефоне и ПК","question":"Проверять на телефоне?","questionItemId":"[\\"request_user_input_async\\",\\"msg_async_live\\",0]"}]</send_user_message_question_reply>';
    const uReply = {
      type: 'userMessage',
      id: 'u_term_reply',
      content: [{ type: 'text', text: replyText }],
    };
    const hist: CodexHistory = {
      turns: [{ id: 'turn_1', status: 'completed', startedAt: 100, completedAt: 105 }],
      items: [
        { turnId: 'turn_1', item: qItem },
        { turnId: 'turn_1', item: uReply },
      ],
    };
    const h = harness({ history: async () => ({ turns: [], items: [] }) });
    await h.chat.start();
    // Live item/started already shows structured questions (no raw list flash)
    h.chat.notify('item/started', { threadId: MAIN, turnId: 'turn_1', item: qItem });
    expect(h.chat.items()).toMatchObject([
      { kind: 'text', id: 'msg_async_live', text: '', questions: [{ index: 0, title: 'Проверять на телефоне?', options: ['Да, на телефоне и ПК', 'Только на ПК'] }] },
    ]);
    h.chat.notify('item/completed', { threadId: MAIN, turnId: 'turn_1', item: qItem });
    h.chat.notify('item/completed', { threadId: MAIN, turnId: 'turn_1', item: uReply });
    expect(h.chat.items()).toMatchObject([
      { kind: 'text', id: 'msg_async_live', questions: [{ index: 0, title: 'Проверять на телефоне?' }] },
      {
        kind: 'user',
        id: 'u_term_reply',
        text: 'Да, на телефоне и ПК',
        questionReplies: [{ itemId: 'msg_async_live', index: 0, question: 'Проверять на телефоне?', answer: 'Да, на телефоне и ПК' }],
      },
    ]);
    // Reload from history preserves identical structured items
    h.chat.applyDirectHistory(MAIN, hist);
    expect(h.chat.items()).toMatchObject([
      { kind: 'text', id: 'msg_async_live', text: '', questions: [{ index: 0, title: 'Проверять на телефоне?', options: ['Да, на телефоне и ПК', 'Только на ПК'] }] },
      {
        kind: 'user',
        id: 'u_term_reply',
        text: 'Да, на телефоне и ПК',
        questionReplies: [{ itemId: 'msg_async_live', index: 0, question: 'Проверять на телефоне?', answer: 'Да, на телефоне и ПК' }],
      },
    ]);
  });
});
