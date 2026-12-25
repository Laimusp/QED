import { afterEach, describe, expect, it, vi } from 'vitest';
import path from 'node:path';
import { CHAT_PAGE, CHAT_RING, type ChatAgent, type ChatItem, type ChatJournalState, type ChatOp, type ChatToolItem, type ServerMessage } from '../../shared/api.js';
import { CHAT_TOOL_LABEL } from '../../shared/labels.js';
import { ChatRefusal, parseAskInput, parsePermissionInput, type AskInput, type HookAnswer } from './asks.js';
import { ChatHub, parseDisplayInput, parseQedAgentTool, parseQedMcpTool } from './hub.js';
import { toolDetail, toolTitle } from './parse.js';
import type { AgentCall, JournalChat, JournalChatOptions } from './types.js';

/** The journal side as the hub sees it: the test sets what it holds and pushes changes. */
class FakeJournal implements JournalChat {
  list: ChatItem[] = [];
  agentList: ChatAgent[] = [];
  state: ChatJournalState = 'wait';
  m: string | undefined;
  md: string | undefined;
  stopped = false;
  switched: string[] = [];
  agentConv = new Map<string, ChatItem[]>();
  private cur: string;
  private gate: Promise<void>;
  open!: () => void;

  constructor(
    readonly o: JournalChatOptions,
    held = false,
  ) {
    this.cur = o.file;
    this.gate = held ? new Promise((r) => (this.open = r)) : Promise.resolve();
  }
  async start(): Promise<void> {
    await this.gate;
  }
  stop(): void {
    this.stopped = true;
  }
  items(): readonly ChatItem[] {
    return this.list;
  }
  agents(): readonly ChatAgent[] {
    return this.agentList;
  }
  journal(): ChatJournalState {
    return this.state;
  }
  model(): string | undefined {
    return this.m;
  }
  mode(): string | undefined {
    return this.md;
  }
  switchFile(file: string): void {
    this.switched.push(file);
    this.cur = file;
  }
  file(): string {
    return this.cur;
  }
  async agentItems(id: string): Promise<ChatItem[] | null> {
    return this.agentConv.get(id) ?? null;
  }
  /** the calls of the agents as their journals tell them (T-126); not set — the side does not tell them */
  agentCalls?(id: string): readonly AgentCall[];
  /** notes of an Esc that took a queued message into a new turn */
  goingOn = new Set<string>();
  goesOnAfter(noteId: string): boolean {
    return this.goingOn.has(noteId);
  }
  /** task-notification note → tool_use_id (T-306) */
  noteTools = new Map<string, string>();
  noteToolUse(noteId: string): string | undefined {
    return this.noteTools.get(noteId);
  }
  /** times of the board's Esc the hub passed on (T-079) */
  escapes: number[] = [];
  escaped(at: number): void {
    this.escapes.push(at);
  }
  /** when Claude Code last began a turn, as the journal tells it (T-099); reads asked of it */
  turn = 0;
  reads = 0;
  turnAt(): number {
    return this.turn;
  }
  async readNow(): Promise<void> {
    this.reads++;
  }
  /** the journal changed: applied to the list, then told to the hub as one batch */
  push(ops: ChatOp[]): void {
    for (const op of ops) {
      if (op.op === 'put') {
        const at = this.list.findIndex((i) => i.id === op.item.id);
        if (at >= 0) this.list[at] = op.item;
        else this.list.push(op.item);
      } else if (op.op === 'del') this.list = this.list.filter((i) => i.id !== op.id);
    }
    this.o.onOps(ops);
  }
}

const S = 's1';
const CWD = path.resolve(path.sep, 'work', 'proj');
const FILE = path.join(path.resolve(path.sep, 'claude'), 'projects', 'k', `${S}.jsonl`);

function setup(o: { held?: boolean; pre?: (j: FakeJournal) => void; liveSettleMs?: number; idleDropMs?: number; endGraceMs?: number } = {}) {
  const made: FakeJournal[] = [];
  const hub = new ChatHub({
    createJournal: (jo) => {
      const j = new FakeJournal(jo, o.held && made.length === 0);
      o.pre?.(j);
      made.push(j);
      return j;
    },
    liveSettleMs: o.liveSettleMs,
    idleDropMs: o.idleDropMs,
    endGraceMs: o.endGraceMs,
  });
  const msgs: Array<Extract<ServerMessage, { type: 'chat-ops' }>> = [];
  const resets: string[] = [];
  const closed: string[] = [];
  hub.on('ops', (session, seq, json) => {
    const m = JSON.parse(json) as Extract<ServerMessage, { type: 'chat-ops' }>;
    expect(m).toMatchObject({ type: 'chat-ops', session, seq });
    msgs.push(m);
  });
  hub.on('reset', (s) => resets.push(s));
  hub.on('closed', (s) => closed.push(s));
  const j = () => made.at(-1)!;
  return { hub, made, j, msgs, resets, closed, ops: () => msgs.flatMap((m) => m.ops) };
}

const text = (id: string, t: string, at = '2026-10-24T10:00:00.000Z'): ChatItem => ({ kind: 'text', id, at, text: t });
const user = (id: string, t: string, at = '2026-10-24T10:00:00.000Z'): ChatItem => ({ kind: 'user', id, at, text: t });
const batch = (message: string, index: number, delta: string, final = false) => parseDisplayInput({ message_id: message, index, delta, final, turn_id: 't' })!;

afterEach(() => {
  vi.useRealTimers();
});

describe('ChatHub: snapshot, pages, numbered changes', () => {
  it('the snapshot after the journal is read: the latest CHAT_PAGE items, older ones by pages', async () => {
    const { hub } = setup({
      pre: (j) => {
        j.list = Array.from({ length: CHAT_PAGE + 50 }, (_, i) => user(`u${i}`, `сообщение ${i}`));
        j.state = 'ok';
        j.m = 'claude-opus-5-5';
        j.md = 'bypassPermissions';
        j.agentList = [{ id: 'a1', tool_use: 'toolu_a', description: 'разбор', type: 'Explore', state: 'running', started: 't', background: true, steps: 3 }];
      },
    });
    hub.open(S, { cwd: CWD, file: FILE, follow: true, pty: true });
    expect(hub.has(S)).toBe(true);
    await hub.whenReady(S);
    const snap = hub.snapshot(S)!;
    expect(snap.items).toHaveLength(CHAT_PAGE);
    expect(snap.items[0].id).toBe('u50');
    expect(snap).toMatchObject({ session: S, more: true, journal: 'ok', model: 'claude-opus-5-5', mode: 'bypassPermissions', agents: [{ id: 'a1' }] });
    expect(snap.seq).toBeGreaterThanOrEqual(Date.now() - 60_000);
    expect(hub.older(S, 'u50')).toEqual({ items: Array.from({ length: 50 }, (_, i) => user(`u${i}`, `сообщение ${i}`)), more: false });
    expect(hub.older(S, 'u0')).toEqual({ items: [], more: false });
    expect(hub.older(S, 'нет такого')).toEqual({ items: [], more: false });
    expect(hub.snapshot('нет')).toBeNull();
  });

  it('one chat-ops per batch of the journal; since: kept → the missed ones, beyond the ring → null (snapshot)', async () => {
    const { hub, j, msgs } = setup();
    hub.open(S, { cwd: CWD, file: FILE, follow: true, pty: true });
    await hub.whenReady(S);
    const s0 = hub.snapshot(S)!.seq;
    j().push([{ op: 'put', item: user('u1', 'раз') }, { op: 'put', item: text('t1', 'два') }]);
    expect(msgs).toHaveLength(1);
    expect(msgs[0]).toEqual({ type: 'chat-ops', session: S, seq: s0 + 1, ops: [{ op: 'put', item: user('u1', 'раз') }, { op: 'put', item: text('t1', 'два') }] });
    j().push([{ op: 'meta', model: 'm' }]);
    expect(hub.since(S, s0)!.map((x) => JSON.parse(x).seq)).toEqual([s0 + 1, s0 + 2]);
    expect(hub.since(S, s0 + 2)).toEqual([]);
    expect(hub.since(S, s0 + 3)).toBeNull(); // a number this channel never gave (another server, another journal)
    expect(hub.since(S, s0 - 1)).toBeNull(); // older than what is kept
    for (let i = 0; i < CHAT_RING + 5; i++) j().push([{ op: 'put', item: user(`x${i}`, String(i)) }]);
    const last = hub.snapshot(S)!.seq;
    expect(hub.since(S, s0 + 2)).toBeNull();
    expect(hub.since(S, last - CHAT_RING)).toHaveLength(CHAT_RING);
    expect(hub.since(S, last - CHAT_RING - 1)).toBeNull();
    expect(hub.since(S, last - 3)!.map((x) => JSON.parse(x).seq)).toEqual([last - 2, last - 1, last]);
  });

  it('a rebuilt conversation: a new number past the old ones, nothing kept, `reset` for the boards', async () => {
    const { hub, j, resets } = setup();
    hub.open(S, { cwd: CWD, file: FILE, follow: true, pty: true });
    await hub.whenReady(S);
    j().push([{ op: 'put', item: user('u1', 'раз') }]);
    const before = hub.snapshot(S)!.seq;
    j().list = [user('n1', 'новое')];
    j().o.onReset!();
    expect(resets).toEqual([S]);
    const after = hub.snapshot(S)!;
    expect(after.seq).toBeGreaterThan(before);
    expect(after.items.map((i) => i.id)).toEqual(['n1']);
    expect(hub.since(S, before)).toBeNull();
    expect(hub.since(S, after.seq)).toEqual([]);
  });

  it('the conversation of an agent: its latest CHAT_PAGE items; no such agent → null', async () => {
    const { hub, j } = setup();
    hub.open(S, { cwd: CWD, file: FILE, follow: true, pty: true });
    await hub.whenReady(S);
    j().agentConv.set('a1', Array.from({ length: CHAT_PAGE + 1 }, (_, i) => text(`a${i}`, String(i))));
    const r = await hub.agentItems(S, 'a1');
    expect(r!.items).toHaveLength(CHAT_PAGE);
    expect(r!.items[0].id).toBe('a1');
    expect(r!.more).toBe(true);
    expect(await hub.agentItems(S, 'a2')).toBeNull();
    expect(await hub.agentItems('нет', 'a1')).toBeNull();
  });
});

describe('ChatHub: the text while Claude prints it (MessageDisplay)', () => {
  it('batches build one live item; the journal’s block takes its place by the same text', async () => {
    const { hub, j, msgs, ops } = setup();
    hub.open(S, { cwd: CWD, file: FILE, follow: true, pty: true });
    await hub.whenReady(S);
    hub.display(S, batch('m1', 0, 'Привет,\n'));
    hub.display(S, batch('m1', 1, '  мир!\n'));
    hub.display(S, batch('m1', 2, '', true)); // the last batch of a text ending with a line break adds nothing
    expect(msgs).toHaveLength(2);
    // the first batch — the whole item; the next ones — only the new text
    expect(ops()).toEqual([
      { op: 'put', item: { kind: 'text', id: 'live:m1', at: expect.any(String), text: 'Привет,\n', live: true } },
      { op: 'append', id: 'live:m1', text: '  мир!\n' },
    ]);
    // a snapshot has it whole
    expect(hub.snapshot(S)!.items).toEqual([{ kind: 'text', id: 'live:m1', at: expect.any(String), text: 'Привет,\n  мир!\n', live: true }]);
    j().push([{ op: 'put', item: text('b1', 'Привет, мир!') }]);
    expect(msgs.at(-1)!.ops).toEqual([{ op: 'put', item: text('b1', 'Привет, мир!'), replace: 'live:m1' }]);
    expect(hub.snapshot(S)!.items).toEqual([text('b1', 'Привет, мир!')]);
    // a late batch of a text the journal took over is ignored
    hub.display(S, batch('m1', 3, 'хвост'));
    expect(msgs).toHaveLength(3);
    expect(hub.snapshot(S)!.items).toHaveLength(1);
  });

  it('batches out of order are put together by their index: such a batch sends the whole item again', async () => {
    const { hub, ops } = setup();
    hub.open(S, { cwd: CWD, file: FILE, follow: true, pty: true });
    await hub.whenReady(S);
    hub.display(S, batch('m1', 1, 'два\n'));
    hub.display(S, batch('m1', 0, 'раз\n'));
    hub.display(S, batch('m1', 2, 'три\n'));
    expect(hub.snapshot(S)!.items).toMatchObject([{ id: 'live:m1', text: 'раз\nдва\nтри\n', live: true }]);
    expect(ops()).toEqual([
      { op: 'put', item: expect.objectContaining({ id: 'live:m1', text: 'два\n' }) },
      { op: 'put', item: expect.objectContaining({ id: 'live:m1', text: 'раз\nдва\n' }) },
      { op: 'append', id: 'live:m1', text: 'три\n' },
    ]);
  });

  it('a settled text that gets one more batch: the whole item, without `live`', async () => {
    const { hub, msgs } = setup();
    hub.open(S, { cwd: CWD, file: FILE, follow: true, pty: true });
    await hub.whenReady(S);
    hub.display(S, batch('m1', 0, 'раз\n'));
    hub.hookEvent(S, 'stop', {});
    hub.display(S, batch('m1', 1, 'два'));
    expect(msgs.at(-1)!.ops).toEqual([{ op: 'put', item: { kind: 'text', id: 'live:m1', at: expect.any(String), text: 'раз\nдва' } }]);
  });

  it('the block came before the last batch: paired by its start; the block before any batch: the batches go', async () => {
    const { hub, j, msgs } = setup();
    hub.open(S, { cwd: CWD, file: FILE, follow: true, pty: true });
    await hub.whenReady(S);
    hub.display(S, batch('m1', 0, 'Первая строка\n'));
    j().push([{ op: 'put', item: text('b1', 'Первая строка\nвторая') }]);
    expect(msgs.at(-1)!.ops).toEqual([{ op: 'put', item: text('b1', 'Первая строка\nвторая'), replace: 'live:m1' }]);
    // the block of m2 before any of its batches: they show nothing
    j().push([{ op: 'put', item: text('b2', 'Ответ целиком.') }]);
    const n = msgs.length;
    hub.display(S, batch('m2', 0, 'Ответ'));
    hub.display(S, batch('m2', 1, ' целиком.', true));
    expect(msgs).toHaveLength(n);
    expect(hub.snapshot(S)!.items.map((i) => i.id)).toEqual(['b1', 'b2']);
  });

  it('a block of another text: it takes the place of the oldest live text whose last batch came; none — added', async () => {
    const { hub, j, msgs } = setup();
    hub.open(S, { cwd: CWD, file: FILE, follow: true, pty: true });
    await hub.whenReady(S);
    hub.display(S, batch('m1', 0, 'printed **one**', true));
    hub.display(S, batch('m2', 0, 'still printing'));
    j().push([{ op: 'put', item: text('b1', 'printed one') }]);
    expect(msgs.at(-1)!.ops).toEqual([{ op: 'put', item: text('b1', 'printed one'), replace: 'live:m1' }]);
    j().push([{ op: 'put', item: text('b2', 'другое') }]);
    expect(msgs.at(-1)!.ops).toEqual([{ op: 'put', item: text('b2', 'другое') }]);
    expect(hub.snapshot(S)!.items.map((i) => i.id)).toEqual(['b1', 'b2', 'live:m2']);
  });

  it('Stop, or 30 s after the last batch: live goes; the block still takes the place later', async () => {
    vi.useFakeTimers();
    const { hub, j, msgs } = setup();
    hub.open(S, { cwd: CWD, file: FILE, follow: true, pty: true });
    await hub.whenReady(S);
    hub.display(S, batch('m1', 0, 'раз', true));
    hub.display(S, batch('m2', 0, 'два'));
    await vi.advanceTimersByTimeAsync(29_999);
    expect(hub.snapshot(S)!.items.every((i) => i.kind === 'text' && i.live)).toBe(true);
    await vi.advanceTimersByTimeAsync(1);
    expect(msgs.at(-1)!.ops).toEqual([{ op: 'put', item: { kind: 'text', id: 'live:m1', at: expect.any(String), text: 'раз' } }]);
    hub.hookEvent(S, 'stop', {});
    expect(msgs.at(-1)!.ops).toEqual([{ op: 'put', item: { kind: 'text', id: 'live:m2', at: expect.any(String), text: 'два' } }]);
    expect(hub.snapshot(S)!.items.some((i) => i.kind === 'text' && i.live)).toBe(false);
    j().push([{ op: 'put', item: text('b2', 'два') }]);
    expect(msgs.at(-1)!.ops).toEqual([{ op: 'put', item: text('b2', 'два'), replace: 'live:m2' }]);
    // no Stop twice: nothing left to settle
    const n = msgs.length;
    hub.hookEvent(S, 'stop', {});
    expect(msgs).toHaveLength(n);
  });

  it('text of a subagent, a session without a chat, a batch without an id: nothing', async () => {
    const { hub, msgs } = setup();
    hub.open(S, { cwd: CWD, file: FILE, follow: true, pty: true });
    await hub.whenReady(S);
    hub.display(S, { ...batch('m1', 0, 'агент'), agentId: 'a1' });
    hub.display('другая', batch('m1', 0, 'x'));
    expect(msgs).toEqual([]);
    expect(parseDisplayInput({ index: 0, delta: 'x' })).toBeNull();
    expect(parseDisplayInput({ message_id: 'm', index: -1, delta: 'x' })).toBeNull();
    expect(parseDisplayInput({ message_id: 'm', index: 0 })).toEqual({ messageId: 'm', index: 0, final: false, delta: '' });
  });

  it('in the snapshot the live text comes after what the journal holds of earlier times', async () => {
    const { hub, j } = setup();
    hub.open(S, { cwd: CWD, file: FILE, follow: true, pty: true });
    await hub.whenReady(S);
    j().push([{ op: 'put', item: user('u1', 'вопрос', new Date(Date.now() - 1000).toISOString()) }]);
    hub.display(S, batch('m1', 0, 'отвечаю'));
    expect(hub.snapshot(S)!.items.map((i) => i.id)).toEqual(['u1', 'live:m1']);
  });
});

const QUESTIONS = [{ question: 'Какой цвет?', header: 'Цвет', options: [{ label: 'синий', description: '' }], multiSelect: false }];
function askInput(tool: 'AskUserQuestion' | 'ExitPlanMode', id = 'toolu_1'): AskInput {
  return parseAskInput({
    session_id: S,
    tool_name: tool,
    tool_use_id: id,
    tool_input: tool === 'AskUserQuestion' ? { questions: QUESTIONS } : { plan: '## План', planFilePath: 'p.md' },
  })!;
}

describe('ChatHub: a question or the plan the hook holds', () => {
  it('the journal has the call: its item with `ask`; the answer → the decision to Claude Code and the item with the answer', async () => {
    const { hub, j, msgs } = setup({ pre: (x) => ((x.list = [{ kind: 'question', id: 'toolu_1', at: 't', questions: QUESTIONS }]), (x.state = 'ok')) });
    hub.open(S, { cwd: CWD, file: FILE, follow: true, pty: true });
    await hub.whenReady(S);
    const got: HookAnswer[] = [];
    const held = hub.holdAsk(S, askInput('AskUserQuestion'), (b) => got.push(b))!;
    expect(msgs.at(-1)!.ops).toEqual([{ op: 'put', item: { kind: 'question', id: 'toolu_1', at: 't', questions: QUESTIONS, ask: held.id } }]);
    expect(hub.snapshot(S)!.items).toEqual([{ kind: 'question', id: 'toolu_1', at: 't', questions: QUESTIONS, ask: held.id }]);
    hub.answer(S, { ask: held.id, answers: { 'Какой цвет?': 'синий' } });
    expect(got).toEqual([{ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'allow', updatedInput: { questions: QUESTIONS, answers: { 'Какой цвет?': 'синий' } } } }]);
    expect(msgs.at(-1)!.ops).toEqual([{ op: 'put', item: { kind: 'question', id: 'toolu_1', at: 't', questions: QUESTIONS, answers: { 'Какой цвет?': 'синий' } } }]);
    // the journal tells the same later: its item as it is
    j().push([{ op: 'put', item: { kind: 'question', id: 'toolu_1', at: 't', questions: QUESTIONS, answers: { 'Какой цвет?': 'синий' } } }]);
    expect(hub.snapshot(S)!.items).toEqual([{ kind: 'question', id: 'toolu_1', at: 't', questions: QUESTIONS, answers: { 'Какой цвет?': 'синий' } }]);
    expect(() => hub.answer(S, { ask: held.id, answers: { 'Какой цвет?': 'синий' } })).toThrow(ChatRefusal);
  });

  it('the journal has not brought the call yet: an item from the hook’s input; the journal’s one gets `ask` and the text', async () => {
    const { hub, j, msgs } = setup();
    hub.open(S, { cwd: CWD, file: FILE, follow: true, pty: true });
    await hub.whenReady(S);
    const got: HookAnswer[] = [];
    const held = hub.holdAsk(S, askInput('ExitPlanMode'), (b) => got.push(b))!;
    expect(msgs.at(-1)!.ops).toEqual([{ op: 'put', item: { kind: 'plan', id: 'toolu_1', at: expect.any(String), plan: '## План', ask: held.id } }]);
    // the journal's plan item without the text (Claude wrote it to a file): the hook's text fills it, `ask` stays; the
    // boards had the hook's item where it came — it moves to the journal's place (del + put), as a snapshot has it
    j().push([{ op: 'put', item: { kind: 'plan', id: 'toolu_1', at: 'j', plan: '' } }]);
    expect(msgs.at(-1)!.ops).toEqual([
      { op: 'del', id: 'toolu_1' },
      { op: 'put', item: { kind: 'plan', id: 'toolu_1', at: 'j', plan: '## План', ask: held.id } },
    ]);
    expect(hub.snapshot(S)!.items).toEqual([{ kind: 'plan', id: 'toolu_1', at: 'j', plan: '## План', ask: held.id }]);
    hub.answer(S, { ask: held.id, approve: false, feedback: 'без миграции' });
    // the PreToolUse lets the call go on; the decision waits for the plan's PermissionRequest
    expect(got).toEqual([{}]);
    expect(hub.snapshot(S)!.items).toEqual([{ kind: 'plan', id: 'toolu_1', at: 'j', plan: '## План', outcome: 'rejected', feedback: 'без миграции' }]);
    expect(hub.planPermission(S, { sessionId: S, input: { plan: '## План', planFilePath: 'p.md' }, permissionMode: 'plan' })).toEqual({
      hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'deny', message: 'без миграции' } },
    });
  });

  it('the plan approved: its PermissionRequest gets allow + its input + the session’s mode before the plan, once', async () => {
    const { hub } = setup();
    hub.open(S, { cwd: CWD, file: FILE, follow: true, pty: true });
    await hub.whenReady(S);
    // the hooks told the modes: bypass before Shift+Tab, then plan
    hub.hookEvent(S, 'user-prompt-submit', { permission_mode: 'bypassPermissions' });
    hub.hookEvent(S, 'user-prompt-submit', { permission_mode: 'plan' });
    const got: HookAnswer[] = [];
    const held = hub.holdAsk(S, askInput('ExitPlanMode'), (b) => got.push(b))!;
    hub.answer(S, { ask: held.id, approve: true });
    expect(got).toEqual([{}]);
    const input = { plan: '## План', planFilePath: 'p.md' };
    expect(hub.planPermission(S, { sessionId: S, input, permissionMode: 'plan' })).toEqual({
      hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'allow', updatedInput: input, updatedPermissions: [{ type: 'setMode', mode: 'bypassPermissions', destination: 'session' }] } },
    });
    // taken: one more request gets {} — Claude Code's window
    expect(hub.planPermission(S, { sessionId: S, input })).toEqual({});
  });

  it('the mode before the plan: the hooks’ first; none told — the journal’s, unless it is plan; neither — no setMode', async () => {
    const { hub, j } = setup();
    hub.open(S, { cwd: CWD, file: FILE, follow: true, pty: true });
    await hub.whenReady(S);
    const input = { plan: '## План' };
    const decide = (approve: boolean) => {
      const held = hub.holdAsk(S, askInput('ExitPlanMode', `toolu_${Math.random().toString(36).slice(2)}`), () => {})!;
      hub.answer(S, { ask: held.id, approve });
      return hub.planPermission(S, { sessionId: S, input, permissionMode: 'plan' }) as { hookSpecificOutput: { decision: { updatedPermissions?: Array<{ mode: string }> } } };
    };
    j().md = 'plan';
    expect(decide(true).hookSpecificOutput.decision).not.toHaveProperty('updatedPermissions');
    j().md = 'bypassPermissions';
    expect(decide(true).hookSpecificOutput.decision.updatedPermissions).toEqual([{ type: 'setMode', mode: 'bypassPermissions', destination: 'session' }]);
    // a mode a hook told wins over the journal's
    hub.hookEvent(S, 'stop', { permission_mode: 'acceptEdits' });
    expect(decide(true).hookSpecificOutput.decision.updatedPermissions).toEqual([{ type: 'setMode', mode: 'acceptEdits', destination: 'session' }]);
  });

  it('the chat’s mode is the hooks’: each change goes as meta {mode}; the journal’s late mode goes only while none is told', async () => {
    const { hub, j, msgs } = setup({ pre: (x) => ((x.state = 'ok'), (x.md = 'default')) });
    hub.open(S, { cwd: CWD, file: FILE, follow: true, pty: true });
    await hub.whenReady(S);
    expect(hub.snapshot(S)!.mode).toBe('default');
    // nothing told yet: the journal's mode goes
    j().push([{ op: 'meta', mode: 'acceptEdits' }]);
    expect(msgs.at(-1)!.ops).toEqual([{ op: 'meta', mode: 'acceptEdits' }]);
    hub.hookEvent(S, 'user-prompt-submit', { permission_mode: 'plan' });
    expect(msgs.at(-1)!.ops).toEqual([{ op: 'meta', mode: 'plan' }]);
    expect(hub.snapshot(S)!.mode).toBe('plan');
    // the same mode again: nothing; the journal's late mode is dropped, its other fields stay
    const n = msgs.length;
    hub.hookEvent(S, 'stop', { permission_mode: 'plan' });
    j().push([{ op: 'meta', mode: 'bypassPermissions' }]);
    expect(msgs).toHaveLength(n);
    j().push([{ op: 'meta', mode: 'bypassPermissions', model: 'claude-haiku-5-5' }]);
    expect(msgs.at(-1)!.ops).toEqual([{ op: 'meta', model: 'claude-haiku-5-5' }]);
    expect(hub.snapshot(S)!.mode).toBe('plan');
    // an approved plan returns the session to its mode before the plan: the chat shows it at once
    hub.hookEvent(S, 'stop', { permission_mode: 'bypassPermissions' });
    hub.hookEvent(S, 'user-prompt-submit', { permission_mode: 'plan' });
    const held = hub.holdAsk(S, askInput('ExitPlanMode'), () => {})!;
    hub.answer(S, { ask: held.id, approve: true });
    hub.planPermission(S, { sessionId: S, input: { plan: '## План' }, permissionMode: 'plan' });
    expect(msgs.at(-1)!.ops).toEqual([{ op: 'meta', mode: 'bypassPermissions' }]);
    expect(hub.snapshot(S)!.mode).toBe('bypassPermissions');
  });

  it('a new note that the person stopped Claude: `interrupted` with its time; not one the journal held at its first read', async () => {
    const { hub, j } = setup({ pre: (x) => ((x.state = 'ok'), (x.list = [{ kind: 'note', id: 'n0', at: 't0', note: 'interrupted', text: 'Остановлено' }])) });
    const told: Array<[string, string]> = [];
    hub.on('interrupted', (s, at) => told.push([s, at]));
    hub.open(S, { cwd: CWD, file: FILE, follow: true, pty: true });
    await hub.whenReady(S);
    expect(told).toEqual([]);
    j().push([{ op: 'put', item: { kind: 'note', id: 'n1', at: '2026-10-24T19:02:11.000Z', note: 'interrupted', text: 'Остановлено' } }]);
    expect(told).toEqual([[S, '2026-10-24T19:02:11.000Z']]);
    // the same note again (a change), another note: nothing
    j().push([{ op: 'put', item: { kind: 'note', id: 'n1', at: '2026-10-24T19:02:11.000Z', note: 'interrupted', text: 'Остановлено' } }]);
    j().push([{ op: 'put', item: { kind: 'note', id: 'n2', at: 't2', note: 'compact', text: 'Сжато' } }]);
    expect(told).toHaveLength(1);
    // the Esc took a queued message into a new turn (T-085): Claude works on it — the note is shown, nobody is told
    j().goingOn.add('n3');
    j().push([{ op: 'put', item: { kind: 'note', id: 'n3', at: '2026-10-26T10:19:30.767Z', note: 'interrupted', text: 'Остановлено' } }]);
    expect(told).toHaveLength(1);
    expect(hub.snapshot(S)!.items.some((i) => i.id === 'n3')).toBe(true);
  });

  it('an Esc of the board goes to the journal side; a message it put back takes the text printed for its turn along, then `returned` (T-079)', async () => {
    const { hub, j, ops } = setup({ pre: (x) => ((x.state = 'ok'), (x.list = [user('u0', 'первое'), text('t0', 'ответ')])) });
    const returned: Array<[string, string]> = [];
    hub.on('returned', (s, at) => returned.push([s, at]));
    hub.stopped('nobody', 1); // no chat of that session: nothing
    hub.open(S, { cwd: CWD, file: FILE, follow: true, pty: true });
    await hub.whenReady(S);
    const sent = new Date(Date.now() - 5_000).toISOString();
    j().push([{ op: 'put', item: user('u1', 'второе', sent) }]);
    hub.display(S, batch('m1', 0, 'Начинаю'));
    expect(hub.snapshot(S)!.items.map((i) => i.id)).toEqual(['u0', 't0', 'u1', 'live:m1']);
    const escAt = Date.now();
    hub.stopped(S, escAt);
    expect(j().escapes).toEqual([escAt]);
    j().push([{ op: 'del', id: 'u1', back: true }]);
    j().o.onTakenBack!(user('u1', 'второе', sent) as Extract<ChatItem, { kind: 'user' }>, escAt);
    expect(ops().slice(-2)).toEqual([{ op: 'del', id: 'u1', back: true }, { op: 'del', id: 'live:m1' }]);
    expect(hub.snapshot(S)!.items.map((i) => i.id)).toEqual(['u0', 't0']);
    expect(returned).toEqual([[S, new Date(escAt).toISOString()]]);
    // its later batches are not shown again
    hub.display(S, batch('m1', 1, ' искать'));
    expect(hub.snapshot(S)!.items.map((i) => i.id)).toEqual(['u0', 't0']);
    // an ended session takes no Esc of the board
    hub.ended(S);
    hub.stopped(S, escAt + 1);
    expect(j().escapes).toEqual([escAt]);
  });

  it('turnSince (T-099): a turn Claude Code began at the time asked or later — the journal read at once, then till the time is over; a hook counts too; no chat — false', async () => {
    vi.useFakeTimers();
    const { hub, j } = setup({ pre: (x) => (x.state = 'ok') });
    expect(await hub.turnSince('nobody', 0, Date.now() + 1_000)).toBe(false);
    hub.open(S, { cwd: CWD, file: FILE, follow: true, pty: true });
    await hub.whenReady(S);
    const t = Date.now();
    j().turn = t + 10;
    expect(await hub.turnSince(S, t, t + 1_000)).toBe(true);
    expect(j().reads).toBe(1);
    // not yet: the journal is looked at again until the turn comes
    j().turn = t - 1;
    const later = hub.turnSince(S, t, t + 1_000);
    await vi.advanceTimersByTimeAsync(120);
    j().turn = t + 130;
    await vi.advanceTimersByTimeAsync(60);
    expect(await later).toBe(true);
    expect(j().reads).toBeGreaterThan(2);
    // none till the end: false once the time is over, not before
    const none = hub.turnSince(S, t + 200, t + 1_000);
    let settled = false;
    void none.then(() => (settled = true));
    await vi.advanceTimersByTimeAsync(500);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(await none).toBe(false);
    // a hook says a turn began (a skill Claude Code took from its queue sends UserPromptSubmit)
    expect(await hub.turnSince(S, Date.now(), Date.now() + 1_000, () => true)).toBe(true);
  });

  it('the plan’s PermissionRequest without a decision → {}: the plan went to the terminal, a new plan, too late, another session', async () => {
    vi.useFakeTimers();
    const { hub } = setup({});
    hub.open(S, { cwd: CWD, file: FILE, follow: true, pty: true });
    await hub.whenReady(S);
    const input = { plan: '## План' };
    // the mode unknown (no hook told one): allow without setMode
    let held = hub.holdAsk(S, askInput('ExitPlanMode', 'toolu_a'), () => {})!;
    hub.answer(S, { ask: held.id, approve: true });
    expect(hub.planPermission('другая', { sessionId: 'другая', input })).toEqual({});
    expect(hub.planPermission(S, { sessionId: S, input })).toEqual({ hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'allow', updatedInput: input } } });
    // to the terminal: nothing waits
    held = hub.holdAsk(S, askInput('ExitPlanMode', 'toolu_b'), () => {})!;
    hub.answer(S, { ask: held.id, terminal: true });
    expect(hub.planPermission(S, { sessionId: S, input })).toEqual({});
    // a decision its request never took does not answer the next plan
    held = hub.holdAsk(S, askInput('ExitPlanMode', 'toolu_c'), () => {})!;
    hub.answer(S, { ask: held.id, approve: false, feedback: 'нет' });
    hub.holdAsk(S, askInput('ExitPlanMode', 'toolu_d'), () => {});
    expect(hub.planPermission(S, { sessionId: S, input })).toEqual({});
    // too late
    const e = hub.asks.ofSession(S)[0];
    hub.answer(S, { ask: e.id, approve: true });
    await vi.advanceTimersByTimeAsync(60_001);
    expect(hub.planPermission(S, { sessionId: S, input })).toEqual({});
  });

  it('order: the hook’s item went before the journal’s Write — the journal’s item goes after it, as in a snapshot', async () => {
    const { hub, j, msgs } = setup();
    hub.open(S, { cwd: CWD, file: FILE, follow: true, pty: true });
    await hub.whenReady(S);
    const held = hub.holdAsk(S, askInput('ExitPlanMode', 'toolu_plan'), () => {})!;
    // the journal brings the Write of the plan file (its call and result) and the plan's call in one batch
    j().push([
      { op: 'put', item: { kind: 'tool', id: 'toolu_w', at: 't1', name: 'Write', title: 'plan.md', status: 'running' } },
      { op: 'put', item: { kind: 'tool', id: 'toolu_w', at: 't1', name: 'Write', title: 'plan.md', status: 'ok' } },
      { op: 'put', item: { kind: 'plan', id: 'toolu_plan', at: 't2', plan: '' } },
      { op: 'put', item: { kind: 'plan', id: 'toolu_plan', at: 't2', plan: '## План' } },
    ]);
    // each id once in the message: the Write, then the plan moved after it
    expect(msgs.at(-1)!.ops).toEqual([
      { op: 'put', item: { kind: 'tool', id: 'toolu_w', at: 't1', name: 'Write', title: 'plan.md', status: 'ok' } },
      { op: 'del', id: 'toolu_plan' },
      { op: 'put', item: { kind: 'plan', id: 'toolu_plan', at: 't2', plan: '## План', ask: held.id } },
    ]);
    expect(hub.snapshot(S)!.items.map((i) => i.id)).toEqual(['toolu_w', 'toolu_plan']);
    // the journal had the call already: no move
    j().push([{ op: 'put', item: { kind: 'question', id: 'toolu_q', at: 't3', questions: QUESTIONS } }]);
    const q = hub.holdAsk(S, askInput('AskUserQuestion', 'toolu_q'), () => {})!;
    j().push([{ op: 'put', item: { kind: 'question', id: 'toolu_q', at: 't3', questions: QUESTIONS, answers: { 'Какой цвет?': 'синий' } } }]);
    expect(msgs.at(-1)!.ops.map((o) => o.op)).toEqual(['put']);
    expect(q.id).toEqual(expect.any(String));
  });

  it('one chat-ops carries each id once: the newest content in the first place; appends between go; a del starts anew', async () => {
    const { hub, j, msgs } = setup();
    hub.open(S, { cwd: CWD, file: FILE, follow: true, pty: true });
    await hub.whenReady(S);
    const agent = (steps: number): ChatAgent => ({ id: 'a1', tool_use: 'toolu_a', description: 'разбор', type: 'Explore', state: 'running', started: 't', background: false, steps });
    j().push([
      { op: 'put', item: user('u1', 'раз') },
      { op: 'agent', agent: agent(0) },
      { op: 'put', item: user('u2', 'два') },
      { op: 'put', item: user('u1', 'раз, правка') },
      { op: 'agent', agent: agent(1) },
      { op: 'del', id: 'u2' },
      { op: 'put', item: user('u2', 'снова') },
    ]);
    expect(msgs.at(-1)!.ops).toEqual([
      { op: 'put', item: user('u1', 'раз, правка') },
      { op: 'agent', agent: agent(1) },
      { op: 'put', item: user('u2', 'два') },
      { op: 'del', id: 'u2' },
      { op: 'put', item: user('u2', 'снова') },
    ]);
  });

  it('Claude Code dropped the request (Esc in the terminal): the item loses `ask`; a late answer → 409', async () => {
    const { hub, msgs } = setup();
    hub.open(S, { cwd: CWD, file: FILE, follow: true, pty: true });
    await hub.whenReady(S);
    const got: HookAnswer[] = [];
    const held = hub.holdAsk(S, askInput('AskUserQuestion'), (b) => got.push(b))!;
    hub.dropAsk(held.id);
    expect(msgs.at(-1)!.ops).toEqual([{ op: 'put', item: { kind: 'question', id: 'toolu_1', at: expect.any(String), questions: QUESTIONS } }]);
    expect(got).toEqual([]);
    let refused: ChatRefusal | null = null;
    try {
      hub.answer(S, { ask: held.id, answers: { 'Какой цвет?': 'синий' } });
    } catch (e) {
      refused = e as ChatRefusal;
    }
    expect(refused).toMatchObject({ status: 409 });
  });

  it('terminal: true → {} and the item without `ask`', async () => {
    const { hub } = setup();
    hub.open(S, { cwd: CWD, file: FILE, follow: true, pty: true });
    await hub.whenReady(S);
    const got: HookAnswer[] = [];
    const held = hub.holdAsk(S, askInput('AskUserQuestion'), (b) => got.push(b))!;
    hub.answer(S, { ask: held.id, terminal: true });
    expect(got).toEqual([{}]);
    expect(hub.snapshot(S)!.items).toEqual([{ kind: 'question', id: 'toolu_1', at: expect.any(String), questions: QUESTIONS }]);
  });

  it('the process exits: held calls get {} at once, live texts settle, the journal is followed END_GRACE_MS more', async () => {
    vi.useFakeTimers();
    const { hub, j } = setup({ endGraceMs: 2000 });
    hub.open(S, { cwd: CWD, file: FILE, follow: true, pty: true });
    await hub.whenReady(S);
    const got: HookAnswer[] = [];
    hub.holdAsk(S, askInput('AskUserQuestion'), (b) => got.push(b));
    hub.display(S, batch('m1', 0, 'печатаю'));
    hub.ended(S);
    expect(got).toEqual([{}]);
    expect(hub.snapshot(S)!.items).toEqual([
      { kind: 'question', id: 'toolu_1', at: expect.any(String), questions: QUESTIONS },
      { kind: 'text', id: 'live:m1', at: expect.any(String), text: 'печатаю' },
    ]);
    expect(j().stopped).toBe(false);
    await vi.advanceTimersByTimeAsync(2000);
    expect(j().stopped).toBe(true);
    // an ended session holds nothing: the hook answers {} itself
    expect(hub.holdAsk(S, askInput('AskUserQuestion', 'toolu_2'), () => {})).toBeNull();
  });

  it('`asks` tells each change of what is held for a session: held, answered, dropped, let go at the exit or the removal', async () => {
    vi.useFakeTimers();
    const { hub } = setup();
    const told: Array<[string, number]> = [];
    hub.on('asks', (s) => told.push([s, hub.asks.ofSession(s).length]));
    hub.open(S, { cwd: CWD, file: FILE, follow: true, pty: true });
    await hub.whenReady(S);
    const a = hub.holdAsk(S, askInput('AskUserQuestion', 'toolu_a'), () => {})!;
    const b = hub.holdAsk(S, askInput('ExitPlanMode', 'toolu_b'), () => {})!;
    expect(told).toEqual([
      [S, 1],
      [S, 2],
    ]);
    hub.answer(S, { ask: a.id, answers: { 'Какой цвет?': 'синий' } });
    expect(told.at(-1)).toEqual([S, 1]);
    // a refused answer changes nothing
    expect(() => hub.answer(S, { ask: a.id, answers: { 'Какой цвет?': 'синий' } })).toThrow(ChatRefusal);
    expect(told).toHaveLength(3);
    hub.dropAsk(b.id);
    expect(told.at(-1)).toEqual([S, 0]);
    hub.holdAsk(S, askInput('AskUserQuestion', 'toolu_c'), () => {});
    hub.ended(S);
    expect(told.slice(-2)).toEqual([
      [S, 1],
      [S, 0],
    ]);
    hub.open('s2', { cwd: CWD, file: FILE, follow: true, pty: true });
    await hub.whenReady('s2');
    hub.holdAsk('s2', askInput('AskUserQuestion', 'toolu_d'), () => {});
    hub.remove('s2');
    expect(told.slice(-2)).toEqual([
      ['s2', 1],
      ['s2', 0],
    ]);
  });

  it('no chat for the session → nothing held', () => {
    const { hub } = setup();
    expect(hub.holdAsk('нет', askInput('AskUserQuestion'), () => {})).toBeNull();
  });
});

describe('ChatHub: the journal file and the life of a channel', () => {
  it('nothing read yet and a hook names another file: the journal is replaced, the boards get a snapshot', async () => {
    const { hub, made, resets } = setup();
    hub.open(S, { cwd: CWD, file: FILE, follow: true, pty: true });
    await hub.whenReady(S);
    const real = path.join(path.dirname(FILE), 'other', `${S}.jsonl`);
    hub.hookEvent(S, 'user-prompt-submit', { transcript_path: real });
    expect(made).toHaveLength(2);
    expect(made[0].stopped).toBe(true);
    expect(made[1].o.file).toBe(real);
    await hub.whenReady(S);
    expect(resets).toEqual([S]);
    // the same path again changes nothing
    hub.hookEvent(S, 'stop', { transcript_path: real });
    expect(made).toHaveLength(2);
  });

  it('a journal that is read: only SessionStart switches it (/clear), a late hook of the old conversation does not', async () => {
    const { hub, made } = setup({ pre: (j) => ((j.state = 'ok'), (j.list = [user('u1', 'раз')])) });
    hub.open(S, { cwd: CWD, file: FILE, follow: true, pty: true });
    await hub.whenReady(S);
    const next = path.join(path.dirname(FILE), 'new-id.jsonl');
    hub.hookEvent(S, 'stop', { transcript_path: next });
    expect(made[0].switched).toEqual([]);
    hub.hookEvent(S, 'session-start', { transcript_path: next, source: 'clear' });
    expect(made[0].switched).toEqual([next]);
    hub.hookEvent(S, 'stop', { transcript_path: FILE });
    expect(made[0].switched).toEqual([next]);
    expect(made).toHaveLength(1);
  });

  it('a transcript path a hook brought before the channel opened is the one it reads', async () => {
    const { hub, made } = setup();
    const real = path.join(path.dirname(FILE), 'real.jsonl');
    hub.hookEvent('s2', 'session-start', { transcript_path: real });
    hub.open('s2', { cwd: CWD, file: FILE, follow: false, pty: false });
    expect(made[0].o.file).toBe(real);
    await hub.whenReady('s2');
    expect(made[0].stopped).toBe(true); // read once: not followed
  });

  it('a channel nobody looks at and no process feeds is forgotten; a pty channel lives while its process does', async () => {
    vi.useFakeTimers();
    const { hub, closed } = setup({ idleDropMs: 1000, endGraceMs: 100 });
    hub.open('old', { cwd: CWD, file: FILE, follow: false, pty: false });
    hub.retain('old');
    await vi.advanceTimersByTimeAsync(5000);
    expect(hub.has('old')).toBe(true);
    hub.release('old');
    await vi.advanceTimersByTimeAsync(999);
    expect(hub.has('old')).toBe(true);
    await vi.advanceTimersByTimeAsync(1);
    expect(hub.has('old')).toBe(false);
    expect(closed).toEqual(['old']);
    hub.open(S, { cwd: CWD, file: FILE, follow: true, pty: true });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(hub.has(S)).toBe(true);
    hub.ended(S);
    await vi.advanceTimersByTimeAsync(100 + 1000);
    expect(hub.has(S)).toBe(false);
  });

  it('the session removed: the channel closes, held calls get {}, the boards are told `closed`', async () => {
    const { hub, closed, j } = setup();
    hub.open(S, { cwd: CWD, file: FILE, follow: true, pty: true });
    await hub.whenReady(S);
    const got: HookAnswer[] = [];
    hub.holdAsk(S, askInput('ExitPlanMode'), (b) => got.push(b));
    hub.remove(S);
    expect(got).toEqual([{}]);
    expect(closed).toEqual([S]);
    expect(j().stopped).toBe(true);
    expect(hub.has(S)).toBe(false);
  });

  it('a board’s pty opened over a channel read for an old journal: it takes its place, the boards get a snapshot', async () => {
    const { hub, made, resets } = setup();
    hub.open(S, { cwd: CWD, file: FILE, follow: false, pty: false });
    hub.retain(S);
    await hub.whenReady(S);
    hub.open(S, { cwd: CWD, file: FILE, follow: true, pty: true });
    expect(made).toHaveLength(2);
    await hub.whenReady(S);
    expect(resets).toEqual([S]);
    // the same pty again: nothing
    hub.open(S, { cwd: CWD, file: FILE, follow: true, pty: true });
    expect(made).toHaveLength(2);
  });

  it('the snapshot waits for the journal’s first read; changes of the hooks meanwhile are in it', async () => {
    const { hub, j } = setup({ held: true });
    hub.open(S, { cwd: CWD, file: FILE, follow: true, pty: true });
    let ready = false;
    void hub.whenReady(S).then(() => (ready = true));
    hub.display(S, batch('m1', 0, 'уже печатаю'));
    await Promise.resolve();
    expect(ready).toBe(false);
    expect(hub.since(S, 0)).toBeNull();
    j().list = [user('u1', 'вопрос', new Date(Date.now() - 1000).toISOString())];
    j().state = 'ok';
    j().open();
    await hub.whenReady(S);
    expect(ready).toBe(true);
    expect(hub.snapshot(S)!.items.map((i) => i.id)).toEqual(['u1', 'live:m1']);
  });

  it('the journal side failing to open or to read costs the conversation only: the chat lives, the hooks’ text goes', async () => {
    const logs: string[] = [];
    const broken = new ChatHub({
      createJournal: () => {
        throw new Error('нет доступа');
      },
      log: (l) => void logs.push(l),
    });
    broken.open(S, { cwd: CWD, file: FILE, follow: true, pty: true });
    await broken.whenReady(S);
    broken.display(S, batch('m1', 0, 'текст идёт'));
    expect(broken.snapshot(S)).toMatchObject({ journal: 'none', items: [{ id: 'live:m1', text: 'текст идёт' }] });
    expect(logs.join('\n')).toMatch(/журнал не открыт \(нет доступа\)/);
    broken.ended(S);
    broken.shutdown();
    const failing = new ChatHub({
      createJournal: (o) =>
        Object.assign(new FakeJournal(o), {
          start: () => Promise.reject(new Error('EBUSY')),
        }),
      log: (l) => void logs.push(l),
    });
    failing.open(S, { cwd: CWD, file: FILE, follow: true, pty: true });
    await failing.whenReady(S);
    expect(failing.snapshot(S)).toMatchObject({ items: [] });
    expect(failing.since(S, failing.snapshot(S)!.seq)).toEqual([]);
    expect(logs.join('\n')).toMatch(/журнал не прочитан \(EBUSY\)/);
    failing.shutdown();
  });

  it('shutdown: every held call gets {}', async () => {
    const { hub } = setup();
    hub.open(S, { cwd: CWD, file: FILE, follow: true, pty: true });
    await hub.whenReady(S);
    const got: HookAnswer[] = [];
    hub.holdAsk(S, askInput('AskUserQuestion'), (b) => got.push(b));
    hub.shutdown();
    expect(got).toEqual([{}]);
    expect(hub.has(S)).toBe(false);
  });
});

describe('ChatHub: a permission the PermissionRequest hook holds (T-095)', () => {
  const BASH = { command: 'rm -rf build', description: 'Remove the build folder' };
  const permInput = (input: Record<string, unknown> = BASH, extra: Record<string, unknown> = {}) =>
    parsePermissionInput({ session_id: 'cc-1', hook_event_name: 'PermissionRequest', tool_name: 'Bash', tool_input: input, permission_mode: 'default', ...extra })!;
  /** the journal's item of a Bash call, as the parser makes it */
  const call = (id: string, input: Record<string, unknown> = BASH, status: 'running' | 'ok' | 'error' = 'running', at = '2026-10-24T10:00:00.000Z', ms?: number): ChatItem => {
    const item: ChatToolItem = { kind: 'tool', id, at, name: 'Bash', title: toolTitle('Bash', input, CWD), ...toolDetail('Bash', input, CWD), status };
    if (ms !== undefined) item.ms = ms;
    return item;
  };
  const later = (s: number) => new Date(Date.now() + s * 1000).toISOString();

  async function open(pre?: (j: FakeJournal) => void) {
    const t = setup({ pre: (x) => ((x.state = 'ok'), pre?.(x)) });
    t.hub.open(S, { cwd: CWD, file: FILE, follow: true, pty: true });
    await t.hub.whenReady(S);
    const events: string[] = [];
    t.hub.on('asks', () => events.push('asks'));
    t.hub.on('interrupted', () => events.push('interrupted'));
    const progress: string[] = [];
    t.hub.on('progress', (_s, at) => progress.push(at));
    return { ...t, events, progress };
  }

  it('held: the session’s permission — what for, the command in full; no chat item; the call’s result in the journal lets it go', async () => {
    const { hub, j, msgs, events } = await open((x) => (x.list = [call('toolu_b')]));
    const got: HookAnswer[] = [];
    const n = msgs.length;
    const held = hub.holdPermission(S, permInput(), (b) => got.push(b))!;
    expect(held).toMatchObject({ kind: 'permission', tool: 'Bash' });
    expect(hub.permissionOf(S)).toEqual({ ask: held.id, tool: 'Bash', title: 'rm -rf build', detail: 'Remove the build folder\n\nrm -rf build' });
    expect(events).toEqual(['asks']);
    // nothing in the chat itself: only the mode its input told
    expect(msgs.slice(n).flatMap((m) => m.ops)).toEqual([{ op: 'meta', mode: 'default' }]);
    // allowed in the terminal's window: the call ran
    j().push([{ op: 'put', item: call('toolu_b', BASH, 'ok', '2026-10-24T10:00:00.000Z', 900) }]);
    expect(got).toEqual([{}]);
    expect(hub.permissionOf(S)).toBeNull();
    expect(events).toEqual(['asks', 'asks']);
    expect(() => hub.answer(S, { ask: held.id, approve: true })).toThrow(ChatRefusal);
  });

  it('the journal brings the call after the hook: paired then; denied in the window (an error result) lets it go too', async () => {
    const { hub, j } = await open();
    const got: HookAnswer[] = [];
    hub.holdPermission(S, permInput(), (b) => got.push(b));
    // a call made next to it ends while the window waits: not its answer
    j().push([{ op: 'put', item: call('toolu_read', { command: 'ls' }, 'running') }, { op: 'put', item: call('toolu_b') }]);
    j().push([{ op: 'put', item: call('toolu_read', { command: 'ls' }, 'ok', later(5), 10) }]);
    expect(hub.permissionOf(S)).not.toBeNull();
    j().push([{ op: 'put', item: call('toolu_b', BASH, 'error') }]);
    expect(got).toEqual([{}]);
    expect(hub.permissionOf(S)).toBeNull();
  });

  it('answered in the chat: allow to Claude Code at once; the call’s result later changes nothing', async () => {
    const { hub, j, events } = await open((x) => (x.list = [call('toolu_b')]));
    const got: HookAnswer[] = [];
    const held = hub.holdPermission(S, permInput(), (b) => got.push(b))!;
    hub.answer(S, { ask: held.id, approve: true });
    expect(got).toEqual([{ hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'allow' } } }]);
    expect(hub.permissionOf(S)).toBeNull();
    expect(events).toEqual(['asks', 'asks']);
    j().push([{ op: 'put', item: call('toolu_b', BASH, 'ok') }]);
    expect(got).toHaveLength(1);
    expect(events).toEqual(['asks', 'asks']);
    // «в терминале» leaves a permission held
    const again = hub.holdPermission(S, permInput(), () => {})!;
    hub.answer(S, { ask: again.id, terminal: true });
    expect(hub.permissionOf(S)?.ask).toBe(again.id);
  });

  it('Esc in the window: the note that the person stopped Claude comes first, then the permission goes', async () => {
    const { hub, j, events } = await open((x) => (x.list = [call('toolu_b')]));
    const got: HookAnswer[] = [];
    hub.holdPermission(S, permInput(), (b) => got.push(b));
    j().push([{ op: 'put', item: { kind: 'note', id: 'n1', at: later(1), note: 'interrupted', text: 'Остановлено' } }]);
    expect(events).toEqual(['asks', 'interrupted', 'asks']);
    expect(got).toEqual([{}]);
    expect(hub.permissionOf(S)).toBeNull();
  });

  it('its call not found: a new step of the conversation after it was asked lets it go; one from before does not', async () => {
    const { hub, j } = await open();
    const got: HookAnswer[] = [];
    // the input differs from what the journal shows: no pair
    hub.holdPermission(S, permInput({ command: 'rm -rf build', description: 'другое' }), (b) => got.push(b));
    j().push([{ op: 'put', item: call('toolu_b') }, { op: 'put', item: text('t-old', 'было раньше', '2026-10-24T10:00:00.000Z') }]);
    expect(got).toEqual([]);
    j().push([{ op: 'put', item: { kind: 'user', id: 'q1', at: later(2), text: 'в очереди', queued: true } }]);
    expect(got).toEqual([]);
    j().push([{ op: 'put', item: text('t-new', 'Папка удалена', later(3)) }]);
    expect(got).toEqual([{}]);
    expect(hub.permissionOf(S)).toBeNull();
  });

  it('an agent’s permission: its description; it goes when the agent goes on; a Stop of the turn leaves it, a prompt takes it', async () => {
    const agent: ChatAgent = { id: 'ag1', tool_use: 'toolu_a', description: 'Собрать снимки', type: 'general-purpose', state: 'running', started: 't', background: true, steps: 4 };
    const { hub, j } = await open((x) => (x.agentList = [agent]));
    const got: HookAnswer[] = [];
    const held = hub.holdPermission(S, permInput(BASH, { agent_id: 'ag1' }), (b) => got.push(b))!;
    expect(hub.permissionOf(S)).toMatchObject({ ask: held.id, agent: 'Собрать снимки' });
    hub.hookEvent(S, 'stop', {});
    expect(hub.permissionOf(S)).not.toBeNull();
    // the main thread compacted meanwhile (T-119): no window of Claude Code closes with it
    hub.hookEvent(S, 'session-start', { source: 'compact' });
    expect(hub.permissionOf(S)).not.toBeNull();
    j().push([{ op: 'agent', agent: { ...agent, last: 'rm -rf build' } }]);
    expect(got).toEqual([]);
    j().push([{ op: 'agent', agent: { ...agent, steps: 5 } }]);
    expect(got).toEqual([{}]);
    // an agent not known yet: no description, and the person's prompt closes every window
    hub.holdPermission(S, permInput(BASH, { agent_id: 'ag2' }), (b) => got.push(b));
    expect(hub.permissionOf(S)).toMatchObject({ agent: '' });
    hub.hookEvent(S, 'user-prompt-submit', {});
    expect(got).toEqual([{}, {}]);
  });

  it('an agent’s permission paired with its call (T-126): the call read after the hook is no step; its result lets it go', async () => {
    const agent: ChatAgent = { id: 'ag1', tool_use: 'toolu_a', description: 'Прогреть выпуск', type: 'general-purpose', state: 'running', started: 't', background: true, steps: 4 };
    const calls: AgentCall[] = [{ id: 'toolu_old', name: 'Bash', input: { command: 'ls' }, done: true }];
    const { hub, j } = await open((x) => {
      x.agentList = [agent];
      x.agentCalls = (id) => (id === 'ag1' ? calls : []);
    });
    const got: HookAnswer[] = [];
    hub.holdPermission(S, permInput(BASH, { agent_id: 'ag1' }), (b) => got.push(b));
    // the agent's journal brings the call the window is for, and one made next to it in the same answer: no step
    calls.push({ id: 'toolu_b', name: 'Bash', input: BASH, done: false }, { id: 'toolu_c', name: 'Read', input: { file_path: 'a.txt' }, done: false });
    j().push([{ op: 'agent', agent: { ...agent, steps: 6, last: 'Чтение · a.txt' } }]);
    expect(got).toEqual([]);
    expect(hub.permissionOf(S)).not.toBeNull();
    // the call next to it ends: still not its answer
    calls[2].done = true;
    j().push([{ op: 'agent', agent: { ...agent, steps: 6, last: 'Чтение · a.txt · ok' } }]);
    expect(got).toEqual([]);
    // allowed in the terminal: the command ran, its result is in the agent's journal
    calls[1].done = true;
    j().push([{ op: 'agent', agent: { ...agent, steps: 7 } }]);
    expect(got).toEqual([{}]);
    expect(hub.permissionOf(S)).toBeNull();
    // paired at once when the call was read before the hook; the agent's end lets it go
    calls.push({ id: 'toolu_d', name: 'Bash', input: BASH, done: false });
    hub.holdPermission(S, permInput(BASH, { agent_id: 'ag1' }), (b) => got.push(b));
    j().push([{ op: 'agent', agent: { ...agent, steps: 9 } }]);
    expect(got).toHaveLength(1);
    j().push([{ op: 'agent', agent: { ...agent, steps: 9, state: 'stopped' } }]);
    expect(got).toEqual([{}, {}]);
  });

  it('windowClosed (T-126): the box back on the screen lets go every permission asked before it, not one asked after', async () => {
    const { hub, events } = await open((x) => (x.list = [call('toolu_b')]));
    const got: string[] = [];
    hub.holdPermission(S, permInput(), () => got.push('main'));
    hub.holdPermission(S, permInput(BASH, { agent_id: 'ag1' }), () => got.push('agent'));
    const seen = Date.now();
    await new Promise((r) => setTimeout(r, 5));
    hub.holdPermission(S, permInput({ command: 'rm -rf dist', description: 'Remove dist' }), () => got.push('later'));
    const n = events.length;
    hub.windowClosed(S, seen);
    expect(got.sort()).toEqual(['agent', 'main']);
    expect(events.slice(n)).toEqual(['asks']);
    expect(hub.permissionOf(S)).toMatchObject({ title: 'rm -rf dist' });
    // nothing held from before: nothing told
    hub.windowClosed(S, seen);
    expect(events.slice(n)).toEqual(['asks']);
    hub.windowClosed('нет', Date.now());
  });

  it('the turn’s Stop, the end of the process, a session without a chat', async () => {
    const { hub } = await open();
    const got: HookAnswer[] = [];
    hub.holdPermission(S, permInput(), (b) => got.push(b));
    hub.hookEvent(S, 'stop', {});
    expect(got).toEqual([{}]);
    hub.holdPermission(S, permInput(), (b) => got.push(b));
    hub.ended(S);
    expect(got).toEqual([{}, {}]);
    expect(hub.permissionOf(S)).toBeNull();
    expect(hub.holdPermission(S, permInput(), () => {})).toBeNull();
    expect(hub.holdPermission('нет', permInput(), () => {})).toBeNull();
  });

  it('progress: the latest new step or call’s result of a batch; a call’s result at the time it came; a queued message — none', async () => {
    const { j, progress } = await open((x) => (x.list = [call('toolu_b')]));
    j().push([{ op: 'put', item: { kind: 'user', id: 'q1', at: '2026-10-24T10:00:05.000Z', text: 'в очереди', queued: true } }]);
    expect(progress).toEqual([]);
    j().push([{ op: 'put', item: call('toolu_b', BASH, 'ok', '2026-10-24T10:00:00.000Z', 61_000) }]);
    expect(progress).toEqual(['2026-10-24T10:01:01.000Z']);
    j().push([{ op: 'put', item: text('t1', 'дальше', '2026-10-24T10:01:05.000Z') }, { op: 'put', item: call('toolu_c', { command: 'ls' }, 'running', '2026-10-24T10:01:06.000Z') }]);
    expect(progress.at(-1)).toBe('2026-10-24T10:01:06.000Z');
    j().push([{ op: 'put', item: { kind: 'note', id: 'n1', at: '2026-10-24T10:02:00.000Z', note: 'error', text: 'API Error' } }]);
    expect(progress).toHaveLength(2);
  });
});

describe('ChatHub: live inter-environment subagent projection (T-274)', () => {
  const CHILD_ID = '11111111-2222-4333-8444-555555555555';
  const CHILD_ID2 = '22222222-3333-4444-8555-666666666666';
  const liveAgent = (over: Partial<ChatAgent> = {}): ChatAgent => ({
    id: CHILD_ID,
    session_id: CHILD_ID,
    program: 'codex',
    model: 'gpt-5.3-codex',
    tool_use: '',
    description: 'проверь API',
    type: '',
    state: 'running',
    started: '2026-11-24T10:00:00.000Z',
    background: false,
    steps: 0,
    ...over,
  });
  const shellTool = (id: string, detail: string, name = 'Bash', at = '2026-11-24T10:00:01.000Z'): ChatToolItem => ({
    kind: 'tool',
    id,
    at,
    name,
    title: detail.split('\n')[0],
    detail,
    status: 'running',
  });

  it('parseQedAgentTool recognizes Claude Code, Codex and Antigravity commands and ignores --list, wait and non-commands', () => {
    expect(parseQedAgentTool(shellTool('t1', 'qed agent --agent codex --desc "проверь API" --stdin'))).toEqual({ desc: 'проверь API', detach: false });
    expect(parseQedAgentTool(shellTool('t1b', 'Запуск Antigravity\n\nqed agent --agent antigravity --model gemini-4-neon --desc "проверь БД" --stdin'))).toEqual({ desc: 'проверь БД', detach: false });
    expect(parseQedAgentTool(shellTool('t2', 'powershell.exe -Command "qed agent start --agent claude --desc \'аудит\' --text hi"', 'PowerShell'))).toEqual({ desc: 'аудит', detach: true });
    expect(parseQedAgentTool(shellTool('t3', `Запуск субагента\n\n& "C:\\bin\\qed.cmd" agent --resume ${CHILD_ID} --stdin`))).toEqual({ resume: CHILD_ID, detach: false });
    expect(parseQedAgentTool(shellTool('t4', 'echo "task" | qed agent --detach --text x'))).toEqual({ detach: true });
    expect(parseQedAgentTool(shellTool('t5', 'qed agent --list --agent codex'))).toBeNull();
    expect(parseQedAgentTool(shellTool('t6', `qed agent wait ${CHILD_ID}`))).toBeNull();
    expect(parseQedAgentTool(shellTool('t7', 'git commit -m "qed agent test"'))).toBeNull();
    expect(parseQedAgentTool({ kind: 'tool', id: 't8', at: 't', name: 'Read', title: 'qed agent', status: 'ok' })).toBeNull();
  });

  it('pairs a parent tool call already in the journal when upsertLiveAgent runs, then updates status and steps in sync', async () => {
    const { hub, j, msgs } = setup({
      pre: (x) => {
        x.state = 'ok';
        x.list = [shellTool('toolu_sub1', 'qed agent --agent codex --desc "проверь API" --stdin')];
      },
    });
    hub.open(S, { cwd: CWD, file: FILE, follow: true, pty: true });
    await hub.whenReady(S);

    hub.upsertLiveAgent(S, liveAgent());
    const snap1 = hub.snapshot(S)!;
    expect(snap1.agents).toEqual([expect.objectContaining({ id: CHILD_ID, session_id: CHILD_ID, program: 'codex', model: 'gpt-5.3-codex', tool_use: 'toolu_sub1', state: 'running' })]);
    expect(snap1.items).toEqual([
      expect.objectContaining({ kind: 'agent', id: 'toolu_sub1', agent: CHILD_ID, description: 'проверь API', status: 'running' }),
    ]);

    hub.upsertLiveAgent(S, liveAgent({ state: 'done', ended: '2026-11-24T10:00:12.000Z', steps: 4, last: 'npm test', result: 'всё чисто' }));
    const snap2 = hub.snapshot(S)!;
    expect(snap2.items).toEqual([expect.objectContaining({ kind: 'agent', id: 'toolu_sub1', agent: CHILD_ID, status: 'ok' })]);
    expect(snap2.agents[0]).toMatchObject({ state: 'done', steps: 4, last: 'npm test', result: 'всё чисто' });
    expect(msgs.at(-1)!.ops.some((op) => op.op === 'agent' && op.agent.id === CHILD_ID && op.agent.steps === 4)).toBe(true);
    // subsequent journal tool update stays projected as agent item
    j().push([{ op: 'put', item: { ...shellTool('toolu_sub1', 'qed agent --agent codex --desc "проверь API" --stdin'), status: 'ok' } }]);
    expect(hub.snapshot(S)!.items[0]).toMatchObject({ kind: 'agent', id: 'toolu_sub1', agent: CHILD_ID, status: 'ok' });
  });

  it('shows a synthetic live card when upsertLiveAgent precedes the journal tool, then replaces it seamlessly when the tool arrives', async () => {
    const { hub, j, msgs } = setup({ pre: (x) => (x.state = 'ok') });
    hub.open(S, { cwd: CWD, file: FILE, follow: true, pty: true });
    await hub.whenReady(S);

    hub.upsertLiveAgent(S, liveAgent({ id: CHILD_ID2, session_id: CHILD_ID2, program: 'claude', model: 'Haiku 5.5', description: 'найди баг' }));
    expect(hub.snapshot(S)!.items).toEqual([
      expect.objectContaining({ kind: 'agent', id: `live-agent:${CHILD_ID2}`, agent: CHILD_ID2, description: 'найди баг', status: 'running' }),
    ]);

    j().push([{ op: 'put', item: shellTool('toolu_late', 'qed agent --agent claude --desc "найди баг" --stdin') }]);
    const lastOps = msgs.at(-1)!.ops;
    expect(lastOps).toContainEqual({
      op: 'put',
      item: expect.objectContaining({ kind: 'agent', id: 'toolu_late', agent: CHILD_ID2, description: 'найди баг' }),
      replace: `live-agent:${CHILD_ID2}`,
    });
    expect(hub.snapshot(S)!.items).toHaveLength(1);
    expect(hub.snapshot(S)!.items[0]).toMatchObject({ kind: 'agent', id: 'toolu_late', agent: CHILD_ID2 });
    expect(hub.snapshot(S)!.agents[0].tool_use).toBe('toolu_late');
  });

  it('T-306: binds Python wrapper shell calls by child UUID in result, ignores qed agent wait, persists tool_use, and suppresses duplicate Фоновая команда notes', async () => {
    const bound: Array<[string, string, string]> = [];
    let jf!: FakeJournal;
    const msgs: Array<{ ops: ChatOp[] }> = [];
    const hub = new ChatHub({
      createJournal: (o) => {
        jf = new FakeJournal(o);
        jf.state = 'ok';
        return jf;
      },
      onLiveAgentBind: (parent, childId, toolUse) => bound.push([parent, childId, toolUse]),
    });
    hub.on('ops', (_s, _seq, json: string) => msgs.push(JSON.parse(json) as { ops: ChatOp[] }));
    hub.open(S, { cwd: CWD, file: FILE, follow: true, pty: true });
    await hub.whenReady(S);

    hub.upsertLiveAgent(S, liveAgent({ id: CHILD_ID, session_id: CHILD_ID, description: 'Проверить API' }));

    // A `qed agent wait <uuid>` call must NOT hijack the plaque
    jf.push([{ op: 'put', item: { ...shellTool('toolu_wait', `qed agent wait ${CHILD_ID}`), status: 'ok', result: `разговор агента ${CHILD_ID}` } }]);
    expect(bound).toEqual([]);

    // A Python wrapper calling `qed agent` prints the child UUID in result → binds & replaces synthetic card
    jf.push([{ op: 'put', item: { ...shellTool('toolu_py', 'python launch_agents.py'), status: 'ok', result: `субагент запущен: ${CHILD_ID}` } }]);
    expect(bound).toEqual([[S, CHILD_ID, 'toolu_py']]);
    expect(hub.snapshot(S)!.items.find((i) => i.id === 'toolu_py')).toMatchObject({ kind: 'agent', agent: CHILD_ID });

    // Background command completion note for the bound tool is suppressed in both live ops and snapshot
    jf.noteTools.set('note_bg_sub', 'toolu_py');
    jf.push([{ op: 'put', item: { kind: 'note', id: 'note_bg_sub', at: '2026-11-24T10:00:20.000Z', note: 'info', text: 'Фоновая команда «python launch_agents.py»: код выхода 0' } }]);
    expect(hub.snapshot(S)!.items.some((i) => i.id === 'note_bg_sub')).toBe(false);

    // Unrelated background command note stays visible
    jf.noteTools.set('note_bg_other', 'toolu_other');
    jf.push([{ op: 'put', item: { kind: 'note', id: 'note_bg_other', at: '2026-11-24T10:00:21.000Z', note: 'info', text: 'Фоновая команда «npm run build»: код выхода 0' } }]);
    expect(hub.snapshot(S)!.items.some((i) => i.id === 'note_bg_other')).toBe(true);
  });

  it('T-307: binds MCP call_agent/start_agent directly by tool_use_id without stealing, supports multi-resume & Antigravity fallback, ignores wait_agent/list_agents, and suppresses 120s MCP background duplicate notes', async () => {
    const bound: Array<[string, string, string]> = [];
    let jf!: FakeJournal;
    const hub = new ChatHub({
      createJournal: (o) => {
        jf = new FakeJournal(o);
        jf.state = 'ok';
        return jf;
      },
      onLiveAgentBind: (parent, childId, toolUse) => bound.push([parent, childId, toolUse]),
    });
    hub.open(S, { cwd: CWD, file: FILE, follow: true, pty: true });
    await hub.whenReady(S);

    const mcpTool = (id: string, name: string, input: Record<string, unknown>, extra: Partial<ChatToolItem> = {}): ChatToolItem => ({
      kind: 'tool',
      id,
      at: '2026-12-07T06:00:00.000Z',
      name,
      title: typeof input.desc === 'string' ? input.desc : '',
      detail: JSON.stringify(input, null, 2),
      status: 'running',
      ...extra,
    });

    // parseQedMcpTool parses call_agent / start_agent and explicitly rejects wait_agent / list_agents
    expect(parseQedMcpTool(mcpTool('m1', 'mcp__qed__call_agent', { desc: 'Аудит', agent: 'codex', prompt: 'x' }))).toMatchObject({
      tool: 'call_agent',
      agent: 'codex',
      desc: 'Аудит',
      promptPrefix: 'x',
      detach: false,
    });
    expect(parseQedMcpTool(mcpTool('m2', 'mcp__qed__start_agent', { role: 'Дизайнер', prompt: 'y' }))).toMatchObject({
      tool: 'start_agent',
      role: 'Дизайнер',
      promptPrefix: 'y',
      detach: true,
    });
    expect(parseQedMcpTool(mcpTool('m3', 'mcp__qed__wait_agent', { session_id: CHILD_ID }))).toBeNull();
    expect(parseQedMcpTool(mcpTool('m3b', 'mcp__qed__send_to_agent', { session_id: CHILD_ID, message: 'проверь крайний случай' }))).toBeNull();
    expect(parseQedMcpTool(mcpTool('m4', 'mcp__qed__list_agents', {}))).toBeNull();
    expect(parseQedMcpTool(mcpTool('m5', 'mcp__qed__close_chat', {}))).toBeNull();
    expect(CHAT_TOOL_LABEL.mcp__qed__send_to_agent).toBe('Сообщение агенту');
    expect(toolTitle('mcp__qed__send_to_agent', { session_id: CHILD_ID, message: 'Проверь крайний случай\nдетали' }, 'C:/repo')).toBe('Проверь крайний случай');

    // 1) Direct tool_use_id match (Claude Code / Codex): upsertLiveAgent arrives BEFORE the journal tool, then tool arrives and replaces synthetic card
    hub.upsertLiveAgent(S, liveAgent({ id: CHILD_ID, session_id: CHILD_ID, tool_use: 'toolu_mcp_1', description: 'Первый аудит' }));
    // Unrelated MCP call_agent with same description must NOT steal CHILD_ID (which has explicit tool_use: toolu_mcp_1)
    jf.push([{ op: 'put', item: mcpTool('toolu_mcp_other', 'mcp__qed__call_agent', { desc: 'Первый аудит', prompt: 'другой' }) }]);
    expect(hub.snapshot(S)!.items.find((i) => i.id === 'toolu_mcp_other')?.kind).toBe('tool');

    // Exact toolu_mcp_1 arrives → replaces synthetic card cleanly
    jf.push([{ op: 'put', item: mcpTool('toolu_mcp_1', 'mcp__qed__call_agent', { desc: 'Первый аудит', prompt: 'проверь' }) }]);
    expect(hub.snapshot(S)!.items.find((i) => i.id === 'toolu_mcp_1')).toMatchObject({ kind: 'agent', agent: CHILD_ID });
    expect(hub.snapshot(S)!.items.some((i) => i.id === `live-agent:${CHILD_ID}`)).toBe(false);
    expect(bound).toContainEqual([S, CHILD_ID, 'toolu_mcp_1']);

    // 2) wait_agent, send_to_agent, list_agents and close_chat never hijack or duplicate a live plaque
    jf.push([
      { op: 'put', item: mcpTool('toolu_wait', 'mcp__qed__wait_agent', { session_id: CHILD_ID }, { status: 'ok', result: `ok [QED subagent: session_id=${CHILD_ID}]` }) },
      { op: 'put', item: mcpTool('toolu_send', 'mcp__qed__send_to_agent', { session_id: CHILD_ID, message: 'Добавь тест' }, { status: 'ok', result: `Уточнение передано (session_id=${CHILD_ID})` }) },
      { op: 'put', item: mcpTool('toolu_list', 'mcp__qed__list_agents', {}, { status: 'ok', result: 'Модели' }) },
      { op: 'put', item: mcpTool('toolu_close', 'mcp__qed__close_chat', {}, { status: 'ok', result: 'Закрытие запланировано' }) },
    ]);
    expect(hub.snapshot(S)!.items.find((i) => i.id === 'toolu_wait')?.kind).toBe('tool');
    expect(hub.snapshot(S)!.items.find((i) => i.id === 'toolu_send')?.kind).toBe('tool');
    expect(hub.snapshot(S)!.items.find((i) => i.id === 'toolu_list')?.kind).toBe('tool');
    expect(hub.snapshot(S)!.items.find((i) => i.id === 'toolu_close')?.kind).toBe('tool');
    expect(hub.snapshot(S)!.items.filter((i) => i.kind === 'agent' && i.agent === CHILD_ID)).toHaveLength(1);

    // 3) Claude Code 120s MCP background transition: tool_result says "moved to the background as task kc7j94qnu" → plaque stays running, completion note is suppressed
    jf.push([
      {
        op: 'put',
        item: mcpTool(
          'toolu_mcp_1',
          'mcp__qed__call_agent',
          { desc: 'Первый аудит', prompt: 'проверь' },
          {
            status: 'ok',
            result: 'MCP tool "qed/call_agent" is still running after 120s. It was moved to the background as task kc7j94qnu and keeps running.',
          },
        ),
      },
    ]);
    expect(hub.snapshot(S)!.items.find((i) => i.id === 'toolu_mcp_1')).toMatchObject({ kind: 'agent', agent: CHILD_ID, status: 'running' });

    jf.push([
      { op: 'put', item: { kind: 'note', id: 'note_mcp_bg_1', at: '2026-12-07T06:03:00.000Z', note: 'info', text: 'MCP task kc7j94qnu (qed/call_agent) completed.' } },
      { op: 'put', item: { kind: 'note', id: 'note_mcp_bg_other', at: '2026-12-07T06:03:01.000Z', note: 'info', text: 'MCP task zzz999 (other/tool) completed.' } },
    ]);
    expect(hub.snapshot(S)!.items.some((i) => i.id === 'note_mcp_bg_1')).toBe(false);
    expect(hub.snapshot(S)!.items.some((i) => i.id === 'note_mcp_bg_other')).toBe(true);

    // 4) Resuming CHILD_ID with a second tool_use_id binds BOTH toolu_mcp_1 and toolu_mcp_2 cleanly
    hub.upsertLiveAgent(S, liveAgent({ id: CHILD_ID, session_id: CHILD_ID, tool_use: 'toolu_mcp_2', description: 'Продолжение' }));
    jf.push([{ op: 'put', item: mcpTool('toolu_mcp_2', 'mcp__qed__call_agent', { resume: CHILD_ID, prompt: 'ещё' }) }]);
    expect(hub.snapshot(S)!.items.find((i) => i.id === 'toolu_mcp_1')).toMatchObject({ kind: 'agent', agent: CHILD_ID });
    expect(hub.snapshot(S)!.items.find((i) => i.id === 'toolu_mcp_2')).toMatchObject({ kind: 'agent', agent: CHILD_ID });

    // 5) Antigravity fallback: findUnboundMcpTool matches running mcp__qed__call_agent by desc/role/resume
    jf.push([{ op: 'put', item: mcpTool('call_agy_99', 'mcp__qed__call_agent', { desc: 'Аудит из Agy', prompt: 'проверь' }) }]);
    expect(hub.findUnboundMcpTool(S, 'call_agent', { desc: 'Аудит из Agy' })).toBe('call_agy_99');
    hub.upsertLiveAgent(S, liveAgent({ id: CHILD_ID2, session_id: CHILD_ID2, tool_use: 'call_agy_99', description: 'Аудит из Agy' }));
    expect(hub.findUnboundMcpTool(S, 'call_agent', { desc: 'Аудит из Agy' })).toBeUndefined();
    expect(hub.snapshot(S)!.items.find((i) => i.id === 'call_agy_99')).toMatchObject({ kind: 'agent', agent: CHILD_ID2 });
  });
});
