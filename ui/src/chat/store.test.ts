import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { END_REASON_IDLE, type ChatAgent, type ChatItem, type ChatOp, type ChatSnapshot, type ClientMessage, type SessionInfo } from '@shared/api';
import { closeTab, getState, openTab, resetStore, setTabView } from '../store';
import {
  AGENT_REFRESH_MS,
  CHAT_ITEMS_MAX,
  CLOCK_SKEW_MS,
  PARKED_MAX,
  ChatHub,
  RESYNC_MS,
  RETURN_WAIT_MS,
  STOP_WAIT_MS,
  chatModel,
  cleanUsage,
  emptyChat,
  normalizeText,
  pendingAsk,
  returnedOf,
  viewOf,
  wantedChats,
  withLocal,
  withOlder,
  withOps,
  withSnapshot,
  type SessionChat,
} from './store';

const T0 = Date.parse('2026-10-24T20:00:00+03:00');
const iso = (ms: number) => new Date(ms).toISOString();
const user = (id: string, text: string, at = T0 + 1000, extra: Partial<ChatItem> = {}): ChatItem => ({ id, at: iso(at), kind: 'user', text, ...extra }) as ChatItem;
const text = (id: string, t: string, live = false): ChatItem => ({ id, at: iso(T0), kind: 'text', text: t, ...(live ? { live } : {}) });
const tool = (id: string, status: 'running' | 'ok' | 'error' = 'running'): ChatItem => ({ id, at: iso(T0), kind: 'tool', name: 'Bash', title: 'npm test', status });
const agent = (id: string, steps = 1, state: ChatAgent['state'] = 'running'): ChatAgent => ({ id, tool_use: `toolu_${id}`, description: `агент ${id}`, type: 'Explore', state, started: iso(T0), background: true, steps });
const snap = (items: ChatItem[], seq = 10, extra: Partial<ChatSnapshot> = {}): ChatSnapshot => ({ session: 's1', seq, items, more: false, agents: [], journal: 'ok', ...extra });
const ids = (c: SessionChat) => c.items.map((x) => x.id);
const loaded = (items: ChatItem[], seq = 10) => withSnapshot(emptyChat('s1'), snap(items, seq));

describe('snapshot and changes', () => {
  it('a snapshot gives the conversation, the agents, the journal and the number of the last change', () => {
    const c = withSnapshot(emptyChat('s1'), snap([user('u1', 'привет'), text('t1', 'ответ')], 7, { more: true, agents: [agent('a1')], model: 'claude-opus-5-5', mode: 'bypassPermissions' }));
    expect(c).toMatchObject({ seq: 7, more: true, journal: 'ok', model: 'claude-opus-5-5', mode: 'bypassPermissions', loadingOlder: false });
    expect(ids(c)).toEqual(['u1', 't1']);
    expect(c.agents.map((a) => a.id)).toEqual(['a1']);
  });

  it('put: a new item at the end, a known one in its place', () => {
    let c = loaded([user('u1', 'a'), text('t1', 'b'), tool('k1')]);
    c = withOps(c, 11, [{ op: 'put', item: text('t2', 'c') }]).chat;
    expect(ids(c)).toEqual(['u1', 't1', 'k1', 't2']);
    c = withOps(c, 12, [{ op: 'put', item: tool('k1', 'ok') }]).chat;
    expect(ids(c)).toEqual(['u1', 't1', 'k1', 't2']);
    expect(c.items[2]).toMatchObject({ status: 'ok' });
    expect(c.seq).toBe(12);
  });

  it('put with replace: takes the place of the live text; its own old copy goes; an unknown target — a plain put', () => {
    let c = loaded([user('u1', 'a'), text('live:1', 'пиш', true), tool('k1')]);
    c = withOps(c, 11, [{ op: 'put', item: text('j1', 'пишу ответ'), replace: 'live:1' }]).chat;
    expect(ids(c)).toEqual(['u1', 'j1', 'k1']);
    // the delivered message over the queued one, while a copy of it is already further down
    c = withOps(c, 12, [{ op: 'put', item: user('queue:1', 'ещё', T0 + 5000, { queued: true }) }, { op: 'put', item: user('u2', 'ещё') }]).chat;
    c = withOps(c, 13, [{ op: 'put', item: user('u2', 'ещё'), replace: 'queue:1' }]).chat;
    expect(ids(c)).toEqual(['u1', 'j1', 'k1', 'u2']);
    c = withOps(c, 14, [{ op: 'put', item: text('j2', 'x'), replace: 'gone' }]).chat;
    expect(ids(c)).toEqual(['u1', 'j1', 'k1', 'u2', 'j2']);
  });

  it('append: the text being printed grows in its place; the journal’s block takes it over', () => {
    let c = loaded([user('u1', 'a'), tool('k1')]);
    c = withOps(c, 11, [{ op: 'put', item: text('live:m1', 'Пишу', true) }]).chat;
    c = withOps(c, 12, [{ op: 'append', id: 'live:m1', text: ' ответ' }]).chat;
    c = withOps(c, 13, [
      { op: 'append', id: 'live:m1', text: '\nвторая строка' },
      { op: 'put', item: tool('k2') },
    ]).chat;
    expect(ids(c)).toEqual(['u1', 'k1', 'live:m1', 'k2']);
    expect(c.items[2]).toEqual(text('live:m1', 'Пишу ответ\nвторая строка', true));
    // the next put of that id carries the whole text; the journal's block replaces it
    c = withOps(c, 14, [{ op: 'put', item: text('live:m1', 'Пишу ответ полностью', true) }]).chat;
    expect(c.items[2]).toMatchObject({ text: 'Пишу ответ полностью' });
    c = withOps(c, 15, [{ op: 'put', item: text('j1', 'Пишу ответ полностью.'), replace: 'live:m1' }]).chat;
    expect(ids(c)).toEqual(['u1', 'k1', 'j1', 'k2']);
  });

  it('append to an item the chat does not hold, or of another kind, is skipped — the number still counts', () => {
    const c = loaded([user('u1', 'a'), tool('k1')], 10);
    const r = withOps(c, 11, [
      { op: 'append', id: 'live:gone', text: 'x' },
      { op: 'append', id: 'k1', text: 'x' },
      { op: 'append', id: 'u1', text: 'x' },
    ]);
    expect(r.gap).toBe(false);
    expect(r.chat.items).toEqual(c.items);
    expect(r.chat.seq).toBe(11);
  });

  it('del, agent and meta', () => {
    let c = loaded([user('u1', 'a'), text('t1', 'b')]);
    const ops: ChatOp[] = [
      { op: 'del', id: 't1' },
      { op: 'agent', agent: agent('a1', 1) },
      { op: 'agent', agent: agent('a2', 1) },
      { op: 'agent', agent: agent('a1', 5, 'done') },
      { op: 'meta', mode: 'plan' },
    ];
    c = withOps({ ...c, model: 'm1' }, 11, ops).chat;
    expect(ids(c)).toEqual(['u1']);
    expect(c.agents.map((a) => [a.id, a.steps, a.state])).toEqual([
      ['a1', 5, 'done'],
      ['a2', 1, 'running'],
    ]);
    expect(c).toMatchObject({ model: 'm1', mode: 'plan', journal: 'ok' });
    c = withOps(c, 12, [{ op: 'meta', journal: 'none' }]).chat;
    expect(c).toMatchObject({ model: 'm1', mode: 'plan', journal: 'none' });
  });

  it('only the next number applies: a repeat is dropped, a gap applies nothing and says so', () => {
    const c = loaded([user('u1', 'a')], 10);
    expect(withOps(c, 10, [{ op: 'del', id: 'u1' }])).toEqual({ chat: c, gap: false });
    expect(withOps(c, 9, [{ op: 'del', id: 'u1' }])).toEqual({ chat: c, gap: false });
    expect(withOps(c, 12, [{ op: 'del', id: 'u1' }])).toEqual({ chat: c, gap: true });
  });

  it('before the snapshot changes wait for it: dropped, no gap', () => {
    const c = emptyChat('s1');
    expect(withOps(c, 5, [{ op: 'put', item: text('t1', 'x') }])).toEqual({ chat: c, gap: false });
  });

  it('a page of older items goes in front, without doubles; a chat changed meanwhile does not take it', () => {
    let c = { ...loaded([user('u3', 'c'), text('t3', 'd')]), more: true, loadingOlder: true };
    c = withOlder(c, 'u3', [user('u1', 'a'), text('t1', 'b'), user('u3', 'c')], true);
    expect(ids(c)).toEqual(['u1', 't1', 'u3', 't3']);
    expect(c).toMatchObject({ more: true, loadingOlder: false });
    const moved = withOlder({ ...c, loadingOlder: true }, 'u3', [user('u0', 'z')], false);
    expect(ids(moved)).toEqual(['u1', 't1', 'u3', 't3']);
    expect(moved.loadingOlder).toBe(false);
  });

  it(`keeps at most ${CHAT_ITEMS_MAX} items: the oldest go and the server is said to have more`, () => {
    const many = Array.from({ length: CHAT_ITEMS_MAX }, (_, i) => text(`t${i}`, String(i)));
    let c = loaded(many);
    expect(c.more).toBe(false);
    c = withOps(c, 11, [{ op: 'put', item: text('new1', 'a') }, { op: 'put', item: text('new2', 'b') }]).chat;
    expect(c.items).toHaveLength(CHAT_ITEMS_MAX);
    expect(c.items[0].id).toBe('t2');
    expect(c.items.at(-1)?.id).toBe('new2');
    expect(c.more).toBe(true);
    // at the limit older pages add nothing, and the view is told there is nothing more to load
    const page = withOlder({ ...c, loadingOlder: true }, 't2', [text('old', 'x')], true);
    expect(page.items).toHaveLength(CHAT_ITEMS_MAX);
    expect(chatModel(page, session()).more).toBe(false);
    // a snapshot over the limit keeps the newest
    const big = withSnapshot(emptyChat('s1'), snap([...many, text('x', 'y')]));
    expect(big.items).toHaveLength(CHAT_ITEMS_MAX);
    expect(big.more).toBe(true);
  });

  it('the tokens per model (T-134): from the snapshot, then each `meta` brings the whole count anew; the view gets them', () => {
    const t = (input: number, requests: number) => ({ input, output: 10, cache_read: 900, cache_write: 0, requests });
    let c = withSnapshot(emptyChat('s1'), snap([user('u1', 'a')], 10, { usage: { 'deepseek/v4': t(100, 1) } }));
    expect(c.usage).toEqual({ 'deepseek/v4': t(100, 1) });
    // a meta without usage leaves it; one with usage replaces it whole (not added to)
    c = withOps(c, 11, [{ op: 'meta', mode: 'plan' }]).chat;
    expect(c.usage).toEqual({ 'deepseek/v4': t(100, 1) });
    c = withOps(c, 12, [{ op: 'meta', usage: { 'deepseek/v4': t(250, 2) } }]).chat;
    expect(c.usage).toEqual({ 'deepseek/v4': t(250, 2) });
    expect(chatModel(c, session('waiting')).usage).toEqual({ 'deepseek/v4': t(250, 2) });
    // a snapshot is the whole state: without usage — none
    expect(withSnapshot(c, snap([], 20)).usage).toBeUndefined();
    expect('usage' in chatModel(withSnapshot(c, snap([], 20)), session('waiting'))).toBe(false);
  });

  it('a broken count never turns into «NaN» money: a bad entry goes, a bad number is 0', () => {
    const c = withSnapshot(emptyChat('s1'), snap([], 10, { usage: { a: { input: 'x', output: -5, cache_read: 7, cache_write: null, requests: 1 }, b: 3, c: null } as never }));
    expect(c.usage).toEqual({ a: { input: 0, output: 0, cache_read: 7, cache_write: 0, requests: 1 } });
    expect(withOps(c, 11, [{ op: 'meta', usage: [1, 2] as never }]).chat.usage).toBeUndefined();
    expect(cleanUsage(null)).toBeUndefined();
    expect(cleanUsage({})).toEqual({});
  });
});

describe('the board’s own messages', () => {
  it('shows at once and goes when its echo comes (spaces aside)', () => {
    let { chat: c, local } = withLocal(loaded([]), 'сделай  тест\nпотом', iso(T0 + 10_000));
    expect(c.local.map((m) => m.id)).toEqual([local.id]);
    c = withOps(c, 11, [{ op: 'put', item: user('u9', 'сделай тест потом', T0 + 11_000) }]).chat;
    expect(c.local).toEqual([]);
  });

  it('an echo queued in Claude Code counts', () => {
    let { chat: c } = withLocal(loaded([]), 'ещё вопрос', iso(T0 + 10_000));
    c = withOps(c, 11, [{ op: 'put', item: user('queue:1', 'ещё вопрос', T0 + 11_000, { queued: true }) }]).chat;
    expect(c.local).toEqual([]);
  });

  it('the same text the chat held before the sending is not its echo', () => {
    let { chat: c } = withLocal(loaded([user('u1', 'да', T0 + 9000)]), 'да', iso(T0 + 10_000));
    c = withOps(c, 11, [{ op: 'put', item: text('t1', 'x') }]).chat;
    expect(c.local).toHaveLength(1);
    // an old «да» loaded with older items, well before the sending: not its echo either
    c = withOlder({ ...c, more: true }, 'u1', [user('u0', 'да', T0 + 10_000 - CLOCK_SKEW_MS - 1)], false);
    expect(c.local).toHaveLength(1);
    c = withOps(c, 12, [{ op: 'put', item: user('u2', 'да', T0 + 10_500) }]).chat;
    expect(c.local).toEqual([]);
  });

  it('T-189: an echo without the invisible characters Claude Code took out of the paste is its echo — no dimmed copy stays', () => {
    // copied from a messenger: a mark of direction, a zero-width space, a soft hyphen, a variation selector off its emoji
    const sent = '[04.11.2026 15:14] Автор:\u200e\nПереслано из канала\n\u200bЦена\u00ad - 92590\n\ufe0fДоставка\r\nА ты посмотришь?';
    let { chat: c } = withLocal(loaded([]), sent, iso(T0 + 10_000));
    c = withOps(c, 11, [{ op: 'put', item: user('u9', '[04.11.2026 15:14] Автор:\nПереслано из канала\nЦена - 92590\nДоставка\nА ты посмотришь?', T0 + 11_000) }]).chat;
    expect(c.local).toEqual([]);
  });

  it('T-189: a `!` command typed without a space takes its echo `! cmd`', () => {
    let { chat: c } = withLocal(loaded([]), '!git status', iso(T0 + 10_000));
    c = withOps(c, 11, [{ op: 'put', item: user('u9', '! git status', T0 + 11_000, { command: true }) }]).chat;
    expect(c.local).toEqual([]);
  });

  it('two equal messages take two echoes, oldest first', () => {
    let c = loaded([]);
    const a = withLocal(c, 'ок', iso(T0 + 10_000));
    const b = withLocal(a.chat, 'ок', iso(T0 + 10_100));
    c = withOps(b.chat, 11, [{ op: 'put', item: user('u1', 'ок', T0 + 10_200) }]).chat;
    expect(c.local.map((m) => m.id)).toEqual([b.local.id]);
    c = withOps(c, 12, [{ op: 'put', item: user('u2', 'ок', T0 + 10_300) }]).chat;
    expect(c.local).toEqual([]);
  });
});

const session = (state: SessionInfo['state'] = 'waiting', id = 's1'): SessionInfo => ({
  session_id: id,
  task: 'T-053',
  state,
  started: iso(T0),
  updated: iso(T0),
  cwd: 'C:\\repo',
  cols: 120,
  rows: 30,
  worktree: false,
});

describe('the model for the view', () => {
  it('takes messages only from a live session without a window of Claude Code open', () => {
    expect(chatModel(undefined, session('waiting'))).toMatchObject({ canSend: true, journal: 'loading', items: [], local: [] });
    expect(chatModel(undefined, session('running')).canSend).toBe(true);
    expect(chatModel(undefined, session('needs_input')).canSend).toBe(false);
    expect(chatModel(undefined, session('ended')).canSend).toBe(false);
  });

  it('the newest question or plan the hook holds', () => {
    const q: ChatItem = { id: 'q1', at: iso(T0), kind: 'question', questions: [], ask: 'ask-1' };
    const p: ChatItem = { id: 'p1', at: iso(T0), kind: 'plan', plan: '# план', ask: 'ask-2' };
    expect(pendingAsk(loaded([q, text('t', 'x')]))).toEqual({ ask: 'ask-1', kind: 'question', item: 'q1' });
    expect(pendingAsk(loaded([q, p]))).toEqual({ ask: 'ask-2', kind: 'plan', item: 'p1' });
    expect(pendingAsk(loaded([{ ...q, ask: undefined, answers: { a: 'b' } }]))).toBeNull();
    expect(pendingAsk(loaded([{ ...q, answers: { a: 'b' } }]))).toBeNull();
    expect(pendingAsk(loaded([{ ...p, outcome: 'approved' }]))).toBeNull();
    expect(pendingAsk(loaded([p, { id: 'c1', at: iso(T0), kind: 'note', note: 'clear', text: 'Новый разговор' }]))).toBeNull();
    expect(normalizeText('  a \n\t b ')).toBe('a b');
  });
});

describe('the hub: one chat per tab, open on the server', () => {
  let sent: ClientMessage[];
  let up: boolean;
  let now: number;
  let hub: ChatHub;
  beforeEach(() => {
    sent = [];
    up = true;
    now = T0;
    hub = new ChatHub(
      (m) => {
        if (up) sent.push(m);
        return up;
      },
      () => now,
    );
  });
  afterEach(() => vi.useRealTimers());

  const connect = () => {
    hub.connected();
    hub.reopen();
  };

  it('a tab opens its chat, a closed tab closes and forgets it', () => {
    connect();
    hub.want(['s1', 's2']);
    expect(sent).toEqual([
      { type: 'chat-open', session: 's1' },
      { type: 'chat-open', session: 's2' },
    ]);
    expect(hub.get('s1')?.journal).toBe('loading');
    sent = [];
    hub.want(['s2']);
    expect(sent).toEqual([{ type: 'chat-close', session: 's1' }]);
    expect(hub.get('s1')).toBeUndefined();
  });

  it('the tabs of a project left and back (T-208): their chats come back at once and open from their last change', () => {
    connect();
    hub.want(['s1', 's2']);
    hub.receive({ type: 'chat', snapshot: snap([user('u1', 'a'), text('t1', 'ответ')], 7) });
    hub.addLocal('s1', 'ушло?');
    const failed = hub.addLocal('s1', 'не дошло')!;
    hub.failLocal('s1', failed.id, 'нет связи');
    sent = [];
    // another project: its tabs instead — the chats of these close on the server
    hub.want(['s9']);
    expect(sent).toEqual([
      { type: 'chat-close', session: 's1' },
      { type: 'chat-close', session: 's2' },
      { type: 'chat-open', session: 's9' },
    ]);
    expect(hub.get('s1')).toBeUndefined();
    sent = [];
    hub.want(['s1', 's2']);
    // s1 had its snapshot: from its last change, its items on screen at once; s2 had none — anew
    expect(sent).toEqual([
      { type: 'chat-close', session: 's9' },
      { type: 'chat-open', session: 's1', since: 7 },
      { type: 'chat-open', session: 's2' },
    ]);
    const back = hub.get('s1')!;
    expect(ids(back)).toEqual(['u1', 't1']);
    // the message still on its way comes back with its echo; the failed one keeps «Повторить»
    expect(back.local.map((m) => m.text)).toEqual(['не дошло']);
    // what it missed applies on top
    hub.receive({ type: 'chat-ops', session: 's1', seq: 8, ops: [{ op: 'put', item: text('t2', 'ещё') }] });
    expect(ids(hub.get('s1')!)).toEqual(['u1', 't1', 't2']);
  });

  it('a session gone for good is not kept; the oldest left go past PARKED_MAX', () => {
    connect();
    const many = Array.from({ length: PARKED_MAX + 2 }, (_, i) => `p${i}`);
    hub.want(many);
    for (const id of many) hub.receive({ type: 'chat', snapshot: { ...snap([user(`u-${id}`, id)], 3), session: id } });
    hub.want(['s1']);
    hub.drop(`p${PARKED_MAX + 1}`);
    sent = [];
    hub.want(many);
    const opens = sent.filter((m) => m.type === 'chat-open');
    // the first two left first: past the limit; the last one removed by the server
    expect(opens.filter((m) => 'since' in m).map((m) => m.session)).toEqual(many.slice(2, PARKED_MAX + 1));
    expect(opens.filter((m) => !('since' in m)).map((m) => m.session)).toEqual(['p0', 'p1', `p${PARKED_MAX + 1}`]);
  });

  it('a new connection: nothing until its first state, then every chat from its last change', () => {
    connect();
    hub.want(['s1', 's2']);
    hub.receive({ type: 'chat', snapshot: snap([user('u1', 'a')], 4) });
    sent = [];
    hub.connected();
    hub.want(['s1', 's2', 's3']);
    expect(sent).toEqual([]);
    hub.reopen();
    expect(sent).toEqual([
      { type: 'chat-open', session: 's1', since: 4 },
      { type: 'chat-open', session: 's2' },
      { type: 'chat-open', session: 's3' },
    ]);
    // one open per connection
    sent = [];
    hub.reopen();
    expect(sent).toEqual([]);
  });

  it('an open that could not go (no connection) goes with the next connection', () => {
    up = false;
    connect();
    hub.want(['s1']);
    up = true;
    connect();
    expect(sent).toEqual([{ type: 'chat-open', session: 's1' }]);
  });

  it('«Остановить» (T-099): an Esc per press — while this board\u2019s Esc is on its way a press sends nothing; the answer (or STOP_WAIT_MS) frees the button', () => {
    vi.useFakeTimers();
    connect();
    hub.want(['s1']);
    hub.receive({ type: 'chat', snapshot: snap([user('u1', 'a')], 4) });
    expect(hub.noteStop('s1')).toBe(true);
    expect(hub.noteStop('s1')).toBe(false);
    expect(chatModel(hub.get('s1'), session('running')).stopping).toBe(true);
    // Claude stopped: the button is gone anyway
    expect(chatModel(hub.get('s1'), session('waiting')).stopping).toBe(false);
    // T-259: while a local message is queued during startup, stopping stays active
    hub.addLocal('s1', 'в очереди');
    expect(chatModel(hub.get('s1'), session('starting')).stopping).toBe(true);
    hub.dropLocal('s1', hub.get('s1')!.local[0].id);
    // the server answered: the next press goes at once — it stops the turn Claude Code took from its queue
    hub.endStop('s1');
    expect(chatModel(hub.get('s1'), session('running')).stopping).toBe(false);
    expect(hub.noteStop('s1')).toBe(true);
    // an answer lost on the way: the button works again after STOP_WAIT_MS
    vi.advanceTimersByTime(STOP_WAIT_MS);
    expect(chatModel(hub.get('s1'), session('running')).stopping).toBe(false);
    expect(hub.noteStop('s1')).toBe(true);
    // a chat not open: the Esc still goes
    expect(hub.noteStop('nobody')).toBe(true);
  });

  it('a message put back (`del` with `back`) after this board\u2019s «Остановить» goes to its field — once; another board\u2019s, a late one, a plain `del` — not', () => {
    connect();
    hub.want(['s1']);
    hub.receive({ type: 'chat', snapshot: snap([user('u0', 'первое'), user('u1', 'второе', T0 + 2000, { images: 2 })], 4) });
    // no press here: the message just goes
    hub.receive({ type: 'chat-ops', session: 's1', seq: 5, ops: [{ op: 'del', id: 'u1', back: true }] });
    expect(ids(hub.get('s1')!)).toEqual(['u0']);
    expect(chatModel(hub.get('s1'), session('waiting')).returned).toBeUndefined();
    // pressed here: the message comes back, with its number of pictures; a put of the same batch counts too
    hub.noteStop('s1');
    hub.receive({ type: 'chat-ops', session: 's1', seq: 6, ops: [{ op: 'del', id: 'u0' }] });
    expect(hub.get('s1')!.returned).toBeUndefined();
    hub.receive({ type: 'chat-ops', session: 's1', seq: 7, ops: [{ op: 'put', item: user('u2', 'третье') }, { op: 'del', id: 'u2', back: true }] });
    expect(chatModel(hub.get('s1'), session('waiting')).returned).toEqual({ id: 'u2', text: 'третье' });
    hub.takeReturned('s1', 'other');
    expect(hub.get('s1')!.returned).toBeDefined();
    hub.takeReturned('s1', 'u2');
    expect(hub.get('s1')!.returned).toBeUndefined();
    // one press — one message back
    hub.receive({ type: 'chat-ops', session: 's1', seq: 8, ops: [{ op: 'put', item: user('u3', 'четвёртое') }, { op: 'del', id: 'u3', back: true }] });
    expect(hub.get('s1')!.returned).toBeUndefined();
    // a press longer than RETURN_WAIT_MS ago: not this board's Esc
    hub.endStop('s1');
    hub.noteStop('s1');
    now += RETURN_WAIT_MS + 1;
    hub.receive({ type: 'chat-ops', session: 's1', seq: 9, ops: [{ op: 'put', item: user('u4', 'пятое') }, { op: 'del', id: 'u4', back: true }] });
    expect(hub.get('s1')!.returned).toBeUndefined();
    expect(returnedOf([user('u5', 'x', T0, { images: 2 })], [{ op: 'del', id: 'u5', back: true }])).toEqual({ id: 'u5', text: 'x', images: 2 });
    expect(returnedOf([text('t1', 'x')], [{ op: 'del', id: 't1', back: true }])).toBeUndefined();
  });

  it('a gap asks for what was missed — once while the answer may be on its way', () => {
    connect();
    hub.want(['s1']);
    hub.receive({ type: 'chat', snapshot: snap([user('u1', 'a')], 4) });
    sent = [];
    hub.receive({ type: 'chat-ops', session: 's1', seq: 6, ops: [{ op: 'del', id: 'u1' }] });
    hub.receive({ type: 'chat-ops', session: 's1', seq: 7, ops: [] });
    expect(sent).toEqual([{ type: 'chat-open', session: 's1', since: 4 }]);
    expect(hub.get('s1')?.items).toHaveLength(1);
    // the missed changes come in order, a repeat of one is dropped
    hub.receive({ type: 'chat-ops', session: 's1', seq: 5, ops: [{ op: 'put', item: text('t1', 'x') }] });
    hub.receive({ type: 'chat-ops', session: 's1', seq: 5, ops: [{ op: 'put', item: text('t2', 'x') }] });
    hub.receive({ type: 'chat-ops', session: 's1', seq: 6, ops: [{ op: 'del', id: 'u1' }] });
    expect(hub.get('s1')?.items.map((x) => x.id)).toEqual(['t1']);
    expect(hub.get('s1')?.seq).toBe(6);
    // no answer: after RESYNC_MS the next gap asks again
    hub.receive({ type: 'chat-ops', session: 's1', seq: 9, ops: [] });
    expect(sent).toHaveLength(1);
    now += RESYNC_MS;
    hub.receive({ type: 'chat-ops', session: 's1', seq: 9, ops: [] });
    expect(sent).toEqual([
      { type: 'chat-open', session: 's1', since: 4 },
      { type: 'chat-open', session: 's1', since: 6 },
    ]);
  });

  it('messages of a chat that is closed are dropped', () => {
    connect();
    hub.receive({ type: 'chat', snapshot: snap([user('u1', 'a')], 4) });
    hub.receive({ type: 'chat-ops', session: 's1', seq: 5, ops: [] });
    expect(hub.get('s1')).toBeUndefined();
  });

  it('older items: one page at a time, the answer joins the chat', () => {
    connect();
    hub.want(['s1']);
    hub.receive({ type: 'chat', snapshot: snap([user('u5', 'a')], 4, { more: true }) });
    sent = [];
    hub.loadOlder('s1');
    hub.loadOlder('s1');
    expect(sent).toEqual([{ type: 'chat-more', session: 's1', before: 'u5' }]);
    expect(hub.get('s1')?.loadingOlder).toBe(true);
    hub.receive({ type: 'chat-older', session: 's1', before: 'u5', items: [user('u4', 'b')], more: false });
    expect(hub.get('s1')).toMatchObject({ more: false, loadingOlder: false });
    expect(hub.get('s1')?.items.map((x) => x.id)).toEqual(['u4', 'u5']);
    sent = [];
    hub.loadOlder('s1');
    expect(sent).toEqual([]);
  });

  it('a page asked on a dropped connection does not hold the next one', () => {
    connect();
    hub.want(['s1']);
    hub.receive({ type: 'chat', snapshot: snap([user('u5', 'a')], 4, { more: true }) });
    hub.loadOlder('s1');
    connect();
    expect(hub.get('s1')?.loadingOlder).toBe(false);
  });

  it('an agent’s conversation: asked on open, again while the agent works and after a reconnect; closed — forgotten', () => {
    vi.useFakeTimers();
    connect();
    hub.want(['s1']);
    hub.receive({ type: 'chat', snapshot: snap([], 4, { agents: [agent('a1')] }) });
    sent = [];
    hub.openAgent('s1', 'a1');
    expect(sent).toEqual([{ type: 'chat-agent', session: 's1', agent: 'a1' }]);
    expect(hub.get('s1')?.agentChats.a1).toEqual({ items: null, more: false });
    hub.receive({ type: 'chat-agent', session: 's1', agent: 'a1', items: [text('x1', 'ищу')], more: false });
    expect(hub.get('s1')?.agentChats.a1.items?.map((x) => x.id)).toEqual(['x1']);
    sent = [];
    hub.receive({ type: 'chat-ops', session: 's1', seq: 5, ops: [{ op: 'agent', agent: agent('a1', 2) }] });
    hub.receive({ type: 'chat-ops', session: 's1', seq: 6, ops: [{ op: 'agent', agent: agent('a1', 3) }] });
    expect(sent).toEqual([]);
    vi.advanceTimersByTime(AGENT_REFRESH_MS);
    expect(sent).toEqual([{ type: 'chat-agent', session: 's1', agent: 'a1' }]);
    sent = [];
    connect();
    expect(sent).toEqual([
      { type: 'chat-open', session: 's1', since: 6 },
      { type: 'chat-agent', session: 's1', agent: 'a1' },
    ]);
    hub.closeAgent('s1', 'a1');
    hub.receive({ type: 'chat-agent', session: 's1', agent: 'a1', items: [], more: false });
    expect(hub.get('s1')?.agentChats).toEqual({});
  });

  it('a message: shown at once, failed — with the reason, sent again — at the end, as new', () => {
    connect();
    hub.want(['s1']);
    hub.receive({ type: 'chat', snapshot: snap([], 4) });
    const a = hub.addLocal('s1', 'первое')!;
    now += 2000;
    const b = hub.addLocal('s1', 'второе')!;
    expect(hub.failLocal('s1', a.id, 'нет связи с сервером')).toBe(true);
    expect(hub.get('s1')?.local.map((m) => [m.text, m.failed])).toEqual([
      ['первое', 'нет связи с сервером'],
      ['второе', undefined],
    ]);
    now += 2000;
    const again = hub.retryLocal('s1', a.id)!;
    expect(hub.get('s1')?.local.map((m) => [m.id, m.failed])).toEqual([
      [b.id, undefined],
      [again.id, undefined],
    ]);
    hub.dropLocal('s1', b.id);
    expect(hub.get('s1')?.local.map((m) => m.id)).toEqual([again.id]);
    // the chat closed: nothing to keep the reason in
    hub.want([]);
    expect(hub.failLocal('s1', again.id, 'x')).toBe(false);
  });

  it('a double press is one message', () => {
    connect();
    hub.want(['s1']);
    hub.addLocal('s1', 'да');
    expect(hub.justSent('s1', 'да')).toBe(true);
    now += 1500;
    expect(hub.justSent('s1', 'да')).toBe(false);
  });

  it('pictures (T-064): counted on the message, sent again with it; pictures only — two messages, not a double press', () => {
    connect();
    hub.want(['s1']);
    hub.receive({ type: 'chat', snapshot: snap([], 4) });
    const a = hub.addLocal('s1', 'смотри', ['AAAA', 'BBBB'])!;
    expect([a.images, a.pictures]).toEqual([2, ['AAAA', 'BBBB']]);
    expect(hub.failLocal('s1', a.id, 'нет связи с сервером')).toBe(true);
    now += 2000;
    const again = hub.retryLocal('s1', a.id)!;
    expect([again.text, again.images, again.pictures]).toEqual(['смотри', 2, ['AAAA', 'BBBB']]);
    now += 2000;
    hub.addLocal('s1', '', ['CCCC']);
    expect(hub.justSent('s1', '', 1)).toBe(true);
    expect(hub.justSent('s1', '', 2)).toBe(false);
    expect(hub.justSent('s1', '')).toBe(false);
    // the echo of a message of pictures only: the journal's text without the marks is ''
    hub.receive({ type: 'chat-ops', session: 's1', seq: 5, ops: [{ op: 'put', item: user('u1', '', now, { images: 1 }) }] });
    expect(hub.get('s1')?.local.map((m) => m.text)).toEqual(['смотри']);
  });

  it('a message whose echo never came goes once the journal is read, stays while there is none', () => {
    connect();
    hub.want(['s1']);
    const m = hub.addLocal('s1', '/compact')!;
    expect(hub.expireLocal('s1', m.id)).toBe(true);
    expect(hub.get('s1')?.local).toHaveLength(1);
    hub.receive({ type: 'chat', snapshot: snap([], 4) });
    expect(hub.expireLocal('s1', m.id)).toBe(false);
    expect(hub.get('s1')?.local).toEqual([]);
  });

  it('a server without the chat: terminals; a chat message from it later — the chat again', () => {
    connect();
    expect(hub.support()).toBe('unknown');
    hub.unsupported();
    expect(hub.support()).toBe('no');
    expect(viewOf({}, 's1', hub.support())).toBe('term');
    hub.want(['s1']);
    hub.receive({ type: 'chat', snapshot: snap([], 1) });
    expect(hub.support()).toBe('yes');
    expect(viewOf({}, 's1', hub.support())).toBe('chat');
    expect(viewOf({ s1: 'term' }, 's1', hub.support())).toBe('term');
  });

  it('tells its listeners about every change it keeps', () => {
    const seen = vi.fn();
    hub.subscribe(seen);
    connect();
    hub.want(['s1']);
    expect(seen).toHaveBeenCalledTimes(1);
    hub.receive({ type: 'chat', snapshot: snap([], 4) });
    expect(seen).toHaveBeenCalledTimes(2);
    hub.receive({ type: 'chat-ops', session: 's1', seq: 4, ops: [] });
    expect(seen).toHaveBeenCalledTimes(2);
  });
});

describe('the view of a tab', () => {
  beforeEach(() => resetStore());
  afterEach(() => resetStore());

  it('the chat by default, the terminal by choice; a closed tab forgets its choice', () => {
    openTab('s1');
    expect(viewOf(getState().dock.views, 's1', 'yes')).toBe('chat');
    setTabView('s1', 'term');
    expect(getState().dock.views).toEqual({ s1: 'term' });
    const before = getState().dock;
    setTabView('s1', 'term');
    expect(getState().dock).toBe(before);
    setTabView('s1', 'chat');
    expect(getState().dock.views).toEqual({});
    setTabView('s1', 'term');
    closeTab('s1');
    expect(getState().dock.views).toEqual({});
  });
});

describe('ChatHub.watchLive: live child subagent subscription without dock tabs (T-274)', () => {
  it('opens child chat on watchLive, survives want() updates and reconnects, and closes only after last release', () => {
    const sent: ClientMessage[] = [];
    const hub = new ChatHub((m) => {
      sent.push(m);
      return true;
    });
    hub.connected();
    hub.reopen();
    hub.want(['parent-1']);
    sent.length = 0;

    const unsub1 = hub.watchLive('child-1');
    expect(sent).toEqual([{ type: 'chat-open', session: 'child-1' }]);
    const unsub2 = hub.watchLive('child-1');
    expect(sent).toHaveLength(1); // ref-counted: no duplicate chat-open

    hub.receive({ type: 'chat', snapshot: { ...snap([user('u1', 'задача')], 5), session: 'child-1' } });
    // Tab changes do not close watched live child chats
    sent.length = 0;
    hub.want(['parent-1', 'parent-2']);
    expect(sent).toEqual([{ type: 'chat-open', session: 'parent-2' }]);
    expect(hub.get('child-1')?.items).toHaveLength(1);

    // Reconnect reopens child chat from its last seq
    sent.length = 0;
    hub.connected();
    hub.reopen();
    expect(sent).toContainEqual({ type: 'chat-open', session: 'child-1', since: 5 });

    // Releasing one watcher keeps it open; releasing the last sends chat-close
    sent.length = 0;
    unsub1();
    expect(sent).toEqual([]);
    expect(hub.get('child-1')).toBeDefined();
    unsub2();
    expect(sent).toEqual([{ type: 'chat-close', session: 'child-1' }]);
    expect(hub.get('child-1')).toBeUndefined();
    expect(hub.peek('child-1')?.items).toHaveLength(1);
  });
});

describe('wantedChats: phone subscribes only to the visible chat, desktop prioritizes active tab (T-282)', () => {
  it('phone closed dock wants none; phone open dock wants only the active tab; desktop puts active tab first', () => {
    const dock = { tabs: ['s1', 's2', 's3'], active: 's2', open: false };
    expect(wantedChats(dock, true)).toEqual([]);
    expect(wantedChats({ ...dock, open: true }, true)).toEqual(['s2']);
    expect(wantedChats({ ...dock, open: true, active: 'gone' }, true)).toEqual([]);
    expect(wantedChats(dock, false)).toEqual(['s2', 's1', 's3']);
    expect(wantedChats({ tabs: ['s1', 's2'], active: 's1', open: true }, false)).toEqual(['s1', 's2']);
  });
});

describe('T-312: chatModel allows sending to idle-asleep top-level sessions so they wake on message', () => {
  const baseSession = (extra: Partial<SessionInfo> = {}): SessionInfo => ({
    session_id: 's1',
    task: null,
    chat: true,
    cwd: 'C:\\repo',
    cols: 80,
    rows: 24,
    state: 'ended',
    worktree: false,
    started: iso(T0),
    updated: iso(T0),
    ...extra,
  });

  it('canSend is true for idle-asleep top-level session, false for normal ended or child subagent', () => {
    expect(chatModel(undefined, baseSession({ end_reason: END_REASON_IDLE })).canSend).toBe(true);
    expect(chatModel(undefined, baseSession({ end_reason: 'exit' })).canSend).toBe(false);
    expect(chatModel(undefined, baseSession({ end_reason: END_REASON_IDLE, parent_session: 'p1' })).canSend).toBe(false);
  });
});

describe('T-353: local quick-question replies keep sendText across retry and reconcile with parsed echo', () => {
  it('reconciles display local bubble with server echo and preserves native wire payload on retry', () => {
    const hub = new ChatHub(() => true, () => T0 + 2000);
    hub.want(['s1']);
    hub.receive({ type: 'chat', snapshot: snap([text('msg_1', '')], 1) });
    const reply = { itemId: 'msg_1', index: 0, question: 'Запустить?', answer: 'Да' };
    const wire = '<send_user_message_question_reply>[{"answer":"Да","question":"Запустить?","questionItemId":"[\\"request_user_input_async\\",\\"msg_1\\",0]"}]</send_user_message_question_reply>';

    const loc = hub.addLocal('s1', 'Да', [], { sendText: wire, questionReply: reply })!;
    expect(loc.text).toBe('Да');
    expect(loc.sendText).toBe(wire);
    expect(hub.hasPendingQuestionReply('s1', 'msg_1', 0)).toBe(true);

    // Failure frees pending lock and retry preserves sendText + questionReply
    expect(hub.failLocal('s1', loc.id, 'нет связи')).toBe(true);
    expect(hub.hasPendingQuestionReply('s1', 'msg_1', 0)).toBe(false);
    const retried = hub.retryLocal('s1', loc.id)!;
    expect(retried.text).toBe('Да');
    expect(retried.sendText).toBe(wire);
    expect(retried.questionReply).toEqual(reply);
    expect(hub.hasPendingQuestionReply('s1', 'msg_1', 0)).toBe(true);

    // Server echo (already cleaned by items.ts) drops local bubble cleanly
    hub.receive({
      type: 'chat-ops',
      session: 's1',
      seq: 2,
      ops: [{ op: 'put', item: user('u_echo', 'Да', T0 + 2500, { questionReplies: [reply] }) }],
    });
    expect(hub.get('s1')!.local).toEqual([]);
    expect(hub.hasPendingQuestionReply('s1', 'msg_1', 0)).toBe(false);
  });

  it('dropFailedQuestionReply clears only failed attempts for that question', () => {
    const hub = new ChatHub(() => true, () => T0 + 2000);
    hub.want(['s1']);
    hub.receive({ type: 'chat', snapshot: snap([], 1) });
    const r0 = { itemId: 'msg_1', index: 0, question: 'Q0', answer: 'A' };
    const r1 = { itemId: 'msg_1', index: 1, question: 'Q1', answer: 'B' };
    const l0 = hub.addLocal('s1', 'A', [], { sendText: 'wire0', questionReply: r0 })!;
    const l1 = hub.addLocal('s1', 'B', [], { sendText: 'wire1', questionReply: r1 })!;
    hub.failLocal('s1', l0.id, 'сбой');
    hub.failLocal('s1', l1.id, 'сбой');
    hub.dropFailedQuestionReply('s1', 'msg_1', 0);
    expect(hub.get('s1')!.local.map((m) => m.id)).toEqual([l1.id]);
  });
});

describe('T-363: failedCode on unavailable Antigravity model survives park/reopen and clears on retry', () => {
  it('stores failedCode, keeps text and pictures on park/reopen, and clears failedCode when retried', () => {
    const hub = new ChatHub(() => true, () => T0 + 2000);
    hub.connected();
    hub.reopen();
    hub.want(['s1']);
    hub.receive({ type: 'chat', snapshot: snap([], 1) });

    const loc = hub.addLocal('s1', 'сохрани этот текст', ['IMG1'])!;
    expect(hub.failLocal('s1', loc.id, 'модель Gemini 4 Neon сейчас недоступна', 'agy-model-unavailable')).toBe(true);
    expect(hub.get('s1')?.local[0]).toMatchObject({
      text: 'сохрани этот текст',
      images: 1,
      failed: 'модель Gemini 4 Neon сейчас недоступна',
      failedCode: 'agy-model-unavailable',
    });

    // Park and reopen (project switch): text, warning, and failedCode remain intact
    hub.want(['s2']);
    hub.want(['s1']);
    expect(hub.get('s1')?.local[0]).toMatchObject({
      text: 'сохрани этот текст',
      failed: 'модель Gemini 4 Neon сейчас недоступна',
      failedCode: 'agy-model-unavailable',
    });

    // Retry clears failed and failedCode while keeping text and pictures
    const retried = hub.retryLocal('s1', loc.id)!;
    expect(retried).toMatchObject({ text: 'сохрани этот текст', images: 1, pictures: ['IMG1'] });
    expect(retried.failed).toBeUndefined();
    expect(retried.failedCode).toBeUndefined();
  });
});

describe('T-405: local file attachments, reconciliation, retry and Esc return', () => {
  it('tracks optimistic ChatFile cards, matches file-only echoes without confusing image-only ones, preserves uploadFiles on retry, and returns file count on Esc', () => {
    const hub = new ChatHub(() => true, () => T0 + 2000);
    hub.want(['s1']);
    hub.receive({ type: 'chat', snapshot: snap([], 1) });

    const upload = [{ name: 'report.html', mime: 'text/html', data: 'PGgxPmhpPC9oMT4=' }];
    const loc = hub.addLocal('s1', '', [], { files: upload })!;
    expect(loc.files).toEqual([{ path: '', name: 'report.html', size: 11, kind: 'page' }]);
    expect(loc.uploadFiles).toEqual(upload);
    expect(hub.justSent('s1', '', 0, 1)).toBe(true);
    expect(hub.justSent('s1', '', 1, 0)).toBe(false);

    // An unrelated image-only echo must NOT drop the file-only local bubble
    hub.receive({ type: 'chat-ops', session: 's1', seq: 2, ops: [{ op: 'put', item: user('u-img', '', T0 + 2500, { images: 1 }) }] });
    expect(hub.get('s1')!.local).toHaveLength(1);

    // Retry keeps uploadFiles intact
    hub.failLocal('s1', loc.id, 'ошибка сети');
    const retried = hub.retryLocal('s1', loc.id)!;
    expect(retried.uploadFiles).toEqual(upload);
    expect(retried.files).toEqual([{ path: '', name: 'report.html', size: 11, kind: 'page' }]);

    // Matching file-only echo clears the local bubble
    const serverFiles = [{ path: 'C:\\repo\\.qed\\sessions\\uploads\\s1\\b\\report.html', name: 'report.html', size: 11, kind: 'page' as const }];
    hub.receive({ type: 'chat-ops', session: 's1', seq: 3, ops: [{ op: 'put', item: user('u-file', '', T0 + 2600, { files: serverFiles }) }] });
    expect(hub.get('s1')!.local).toEqual([]);

    // Esc return carries files count alongside images
    expect(returnedOf([user('u-file', 'текст', T0 + 2600, { images: 1, files: serverFiles })], [{ op: 'del', id: 'u-file', back: true }])).toEqual({
      id: 'u-file',
      text: 'текст',
      images: 1,
      files: 1,
    });
  });
});
